# This file is Copyright 2026 the FaultLine author and licensed under the
# Volatility Software License 1.0, which is available at
# https://www.volatilityfoundation.org/license/vsl-v1.0
"""FaultLine: who controls whose page faults, recovered from one memory image.

Linux userfaultfd(2) lets a process hand the resolution of its own page faults
to whoever holds a file descriptor. That descriptor can be passed to another
process and closed by its creator, after which nothing in the target's
descriptor table, open files or mappings names the process in control.

The kernel still has to know. This plugin follows its references:

    task_struct -> mm_struct -> vm_area_struct -> userfaultfd_ctx     (target)
    task_struct -> files_struct -> file        -> userfaultfd_ctx     (holder)
    userfaultfd_ctx wait queues -> task_struct           (frozen / waiting now)
    socket -> sk_buff -> scm_fp_list -> file   -> userfaultfd_ctx  (in transit)

With --pages it also looks at what was supplied: for each page that has arrived
in a registered range, it searches every process for the same 4096 bytes, which
shows whether the process in control still holds the original.

It then checks the kernel's own reference counts against what it found, so a
reference that was missed is reported instead of silently omitted.

Everything is keyed on kernel object addresses. Names and PIDs are labels only.
"""

import hashlib
import json
import logging
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from volatility3.framework import constants, exceptions, interfaces, renderers
from volatility3.framework.configuration import requirements
from volatility3.framework.objects import utility
from volatility3.framework.renderers import format_hints
from volatility3.plugins.linux import pslist

vollog = logging.getLogger(__name__)

SCHEMA = "faultline/1"

# include/linux/mm.h. These are preprocessor constants, so symbol tables do not
# carry them. MISSING and WP never moved; MINOR did (see _minor_bit).
VM_UFFD_MISSING = 0x200
VM_UFFD_WP = 0x1000
# No kernel up to 7.x defines these vm_flags bits (63 is VM_SEALED on 6.10+), so
# a value with any of them set is not a real vm_flags.
VM_NEVER_DEFINED = ((1 << 63) - 1) & ~((1 << 44) - 1)

THREAD_SIZE = 16 << 10  # arch/x86/include/asm/page_64_types.h, without KASAN
PF_KTHREAD = 0x00200000  # include/linux/sched.h

# include/uapi/linux/userfaultfd.h (stable ABI)
UFFD_EVENTS = {0x12: "pagefault", 0x13: "fork", 0x14: "remap", 0x15: "remove", 0x16: "unmap"}
UFFD_FAULT_WRITE, UFFD_FAULT_WP, UFFD_FAULT_MINOR = 1, 2, 4
UFFD_USER_MODE_ONLY = 1
UFFD_FEATURES = [
    "PAGEFAULT_FLAG_WP", "EVENT_FORK", "EVENT_REMAP", "EVENT_REMOVE",
    "MISSING_HUGETLBFS", "MISSING_SHMEM", "EVENT_UNMAP", "SIGBUS", "THREAD_ID",
    "MINOR_HUGETLBFS", "MINOR_SHMEM", "EXACT_ADDRESS", "WP_HUGETLBFS_SHMEM",
    "WP_UNPOPULATED", "POISON", "WP_ASYNC", "MOVE",
]  # fmt: skip
UFFD_FEATURE_INITIALIZED = 1 << 31  # fs/userfaultfd.c, set by UFFDIO_API

SLEEPS_IN = {"read": "read()", "poll": "poll()", "epoll": "epoll_wait()"}

AF_UNIX = 1
MAX_FDS = 500_000
MAX_LIST = 10_000
MAX_COUNTED_PAGES = 65_536

Obj = interfaces.objects.ObjectInterface


class _Walker:
    """Reads one image and builds the canonical evidence graph."""

    def __init__(self, context, module_name: str) -> None:
        self.context = context
        self.kernel = context.modules[module_name]
        self.module_name = module_name
        self.layer = context.layers[self.kernel.layer_name]
        self.unknowns: List[Dict[str, Any]] = []

        if not self.kernel.has_type("userfaultfd_ctx") or not self.kernel.has_symbol(
            "userfaultfd_fops"
        ):
            raise exceptions.SymbolError(
                "userfaultfd_ctx",
                self.kernel.symbol_table_name,
                "FaultLine: these symbols have no userfaultfd support. Either the "
                "kernel was built without CONFIG_USERFAULTFD, or the symbol table is "
                "stripped (BTF without static symbols). No conclusion can be drawn.",
            )

        self.fops = {
            self._symbol(name): name
            for name in ("userfaultfd_fops", "eventpoll_fops", "socket_file_ops")
            if self.kernel.has_symbol(name)
        }
        self.wakers = {
            self._symbol(name): via
            for name, via in (
                ("default_wake_function", "read"),
                ("pollwake", "poll"),
                ("ep_poll_callback", "epoll"),
            )
            if self.kernel.has_symbol(name)
        }
        self.release = self._release()
        minor_bit = self._minor_bit(self.release)
        self.minor_mask = 1 << minor_bit if minor_bit else 0

        self.tasks: Dict[int, Dict[str, Any]] = {}  # task address -> description
        self.task_objs: Dict[int, Obj] = {}
        self.contexts: Dict[int, Dict[str, Any]] = {}
        self.ctx_objs: Dict[int, Obj] = {}
        self.epolls: Dict[int, List[Dict[str, Any]]] = {}  # eventpoll -> who has it open
        self.spaces: List[Tuple[Obj, List[Dict[str, Any]]]] = []  # one task per mm, its users

    # -- small helpers -----------------------------------------------------

    def _symbol(self, name: str) -> int:
        return self._low(self.kernel.get_absolute_symbol_address(name))

    def _low(self, address: int) -> int:
        """The layer's masked form, in which addresses can be compared."""
        return int(address) & self.layer.address_mask

    def _hex(self, address: int) -> str:
        """Canonical form, as a debugger or /proc/kallsyms would print it."""
        return f"{self.layer.canonicalize(self._low(address)):#x}"

    def _object(self, type_name: str, address: int) -> Obj:
        return self.kernel.object(type_name, offset=int(address), absolute=True)

    def _container(self, address: int, type_name: str, member: str) -> Obj:
        offset = self.kernel.get_type(type_name).relative_child_offset(member)
        return self._object(type_name, address - offset)

    def _readable(self, address: int, type_name: str) -> bool:
        size = self.kernel.get_type(type_name).size
        return bool(address) and self.layer.is_valid(int(address), size)

    def _step(self, obj: Obj, path: str) -> Dict[str, str]:
        """One pointer read: which field, where it lives, and what it holds."""
        value = obj
        for part in path.split("."):
            value = getattr(value, part)
        type_name = obj.vol.type_name.split(constants.BANG)[-1]
        return {
            "field": f"{type_name}.{path}",
            "at": self._hex(value.vol.offset),
            "value": self._hex(int(value)),
        }

    def _unknown(self, what: str, address: Optional[int], why: str) -> None:
        entry = {"what": what, "address": self._hex(address) if address else None, "why": why}
        if entry not in self.unknowns:
            self.unknowns.append(entry)

    def _release(self) -> str:
        try:
            uts = self.kernel.object_from_symbol("init_uts_ns")
            return utility.array_to_string(uts.name.release)
        except (exceptions.InvalidAddressException, exceptions.SymbolError):
            return ""

    @staticmethod
    def _minor_bit(release: str) -> Optional[int]:
        """VM_UFFD_MINOR has had three positions; None if it cannot be decoded."""
        match = re.match(r"(\d+)\.(\d+)", release)
        if not match:
            return None
        version = (int(match[1]), int(match[2]))
        if version >= (6, 15):
            return 41
        if version >= (6, 6):
            return 38
        return 37 if version >= (5, 13) else None

    # -- tasks -------------------------------------------------------------

    def _describe_task(self, task: Obj, linked: bool = True) -> Dict[str, Any]:
        address = self._low(task.vol.offset)
        if address in self.tasks:
            return self.tasks[address]
        try:
            uid: Optional[int] = int(task.cred.uid)
        except (exceptions.InvalidAddressException, AttributeError, TypeError):
            uid = None
        self.tasks[address] = info = {
            "pid": int(task.tgid),
            "tid": int(task.pid),
            "comm": utility.array_to_string(task.comm),
            "uid": uid,
            "task": self._hex(address),
            "in_task_list": linked,
        }
        self.task_objs[address] = task
        return info

    def _task_at(self, pointer: int) -> Optional[Dict[str, Any]]:
        address = self._low(pointer)
        if address in self.tasks:
            return self.tasks[address]
        if not self._readable(address, "task_struct"):
            return None
        task = self._object("task_struct", address)
        if not (0 < int(task.pid) < 1 << 22 and 0 < int(task.tgid) < 1 << 22):
            return None
        return self._describe_task(task, linked=False)

    def _sleeper(self, pointer: int, on_stack: int) -> Optional[Dict[str, Any]]:
        """The thread behind a wait entry, if the entry is on its kernel stack.

        Threads that sleep in the kernel queue an entry from their own stack. A
        damaged pointer can name some other real task; it cannot also make that
        task own this stack. So a thread is only named when both agree.
        """
        info = self._task_at(pointer)
        if info is None:
            return None
        task = self.task_objs[int(info["task"], 16) & self.layer.address_mask]
        try:
            base = self._low(task.stack)
        except exceptions.InvalidAddressException:
            return None
        if base <= self._low(on_stack) < base + THREAD_SIZE:
            return info
        self._unknown(
            "thread", on_stack,
            f"entry names TID {info['tid']} but is not on that thread's kernel stack; withheld",
        )  # fmt: skip
        return None

    # -- contexts ----------------------------------------------------------

    def _context(self, address: int) -> Optional[Dict[str, Any]]:
        """Validate a userfaultfd_ctx once and register it under its address."""
        address = self._low(address)
        if address in self.contexts:
            return self.contexts[address]
        if not self._readable(address, "userfaultfd_ctx"):
            self._unknown("userfaultfd context", address, "memory not present in the image")
            return None
        ctx = self._object("userfaultfd_ctx", address)
        refs = int(ctx.refcount.refs.counter)
        features = int(ctx.features)
        problems = []
        if not 0 < refs < 1 << 20:
            problems.append(f"implausible reference count {refs}")
        if not self._readable(int(ctx.mm), "mm_struct"):
            problems.append("mm_struct pointer is not readable")
        for queue in ("fault_pending_wqh", "fault_wqh", "fd_wqh", "event_wqh"):
            if not self._list_ok(getattr(ctx, queue)):
                problems.append(f"{queue} is not a valid list")
        if problems:
            self._unknown("userfaultfd context", address, "; ".join(problems))
            return None
        self.ctx_objs[address] = ctx
        self.contexts[address] = record = {
            "address": self._hex(address),
            "mm": self._hex(int(ctx.mm)),
            "features": [n for i, n in enumerate(UFFD_FEATURES) if features >> i & 1],
            "api_ready": bool(features & UFFD_FEATURE_INITIALIZED),
            "user_mode_only": bool(int(ctx.flags) & UFFD_USER_MODE_ONLY),
            "released": bool(ctx.released),
            "refcount": refs,
            "files": {},
            "targets": [],
            "ranges": [],
            "holders": [],
            "in_flight": [],
            "faults": [],
            "events": [],
            "waiters": [],
            "withheld": None,
        }
        return record

    # -- wait queues -------------------------------------------------------

    def _list_ok(self, head: Obj) -> bool:
        try:
            anchor = self._low(head.head.vol.offset)
            return (
                self._low(head.head.next.prev) == anchor
                and self._low(head.head.prev.next) == anchor
            )
        except exceptions.InvalidAddressException:
            return False

    def _wait_entries(self, head: Obj, what: str) -> Iterable[Obj]:
        """Entries of a wait_queue_head, verifying both links at each hop."""
        anchor = self._low(head.head.vol.offset)
        previous, cursor = anchor, self._low(head.head.next)
        for _ in range(MAX_LIST):
            if cursor == anchor:
                return
            try:
                entry = self._container(cursor, "wait_queue_entry", "entry")
                if self._low(entry.entry.prev) != previous:
                    self._unknown(what, cursor, "list links disagree; rest of queue not read")
                    return
                yield entry
                previous, cursor = cursor, self._low(entry.entry.next)
            except exceptions.InvalidAddressException:
                self._unknown(what, cursor, "queue entry not present in the image")
                return
        self._unknown(what, anchor, f"queue longer than {MAX_LIST} entries; truncated")

    # -- pass 1: tasks, mappings, descriptors ------------------------------

    def walk_tasks(self) -> None:
        seen_mm: Dict[int, List[Dict[str, Any]]] = {}
        threads: Dict[int, int] = {}  # tgid -> threads recovered
        seen_files: Dict[int, List[Dict[str, Any]]] = {}
        mms, tables = [], []
        for task in pslist.PsList.list_tasks(
            self.context, self.module_name, include_threads=True
        ):
            try:
                info = self._describe_task(task)
                threads[info["pid"]] = threads.get(info["pid"], 0) + 1
                mm, files = self._low(task.mm), self._low(task.files)
                alive = not int(task.exit_state)
                if alive and not mm and not int(task.flags) & PF_KTHREAD:
                    self._unknown(
                        "task", task.vol.offset,
                        f"PID {info['pid']} is a live user process without an address space",
                    )  # fmt: skip
            except exceptions.InvalidAddressException:
                self._unknown("task", task.vol.offset, "task_struct only partly readable")
                continue
            if mm:
                if mm not in seen_mm:
                    seen_mm[mm] = []
                    mms.append((mm, task))
                if info["pid"] not in [t["pid"] for t in seen_mm[mm]]:
                    seen_mm[mm].append(info)
            if files:
                if files not in seen_files:
                    seen_files[files] = []
                    tables.append((files, task))
                seen_files[files].append(info)

        self._check_task_list(threads)
        for mm, task in mms:
            self._walk_mappings(task, mm, seen_mm[mm])
            self.spaces.append((task, seen_mm[mm]))
        sockets: Dict[int, List[Dict[str, Any]]] = {}
        for files, task in tables:
            self._walk_descriptors(task, files, seen_files[files], sockets)
        for sock, owners in sockets.items():
            self._walk_socket(sock, owners)

    def _check_task_list(self, threads: Dict[int, int]) -> None:
        """Report tasks the process listing left out.

        PsList drops any task that fails validation without saying so. Walk the
        same list link by link and compare, so an omission becomes an unknown.
        """
        init = self.kernel.object_from_symbol("init_task")
        anchor = self._low(init.tasks.vol.offset)
        previous, cursor = anchor, self._low(init.tasks.next)
        for _ in range(MAX_FDS):
            if cursor == anchor:
                return
            try:
                task = self._container(cursor, "task_struct", "tasks")
                if self._low(task.tasks.prev) != previous:
                    self._unknown("task list", cursor, "links disagree; later tasks may be missing")
                    return
                pid, count = int(task.tgid), int(task.signal.nr_threads)
                if self._low(task.vol.offset) not in self.tasks:
                    self._unknown("task", task.vol.offset, f"PID {pid} failed validation and was skipped")
                elif threads.get(pid, 0) != count:
                    self._unknown(
                        "task", task.vol.offset,
                        f"PID {pid}: kernel counts {count} threads, {threads.get(pid, 0)} recovered",
                    )  # fmt: skip
                previous, cursor = cursor, self._low(task.tasks.next)
            except exceptions.InvalidAddressException:
                self._unknown("task list", cursor, "a task is not present; later tasks may be missing")
                return

    def _walk_mappings(self, task: Obj, mm: int, users: List[Dict[str, Any]]) -> None:
        if not self._readable(mm, "mm_struct"):
            self._unknown("address space", mm, f"mm_struct of PID {users[0]['pid']} not readable")
            return
        seen = 0
        try:
            for vma in task.mm.get_vma_iter():
                seen += 1
                try:
                    pointer = self._low(vma.vm_userfaultfd_ctx.ctx)
                    if pointer:
                        self._add_range(task, vma, pointer, mm)
                    elif int(vma.vm_flags) & (VM_UFFD_MISSING | VM_UFFD_WP | self.minor_mask):
                        self._unknown(
                            "registered range", vma.vol.offset,
                            f"PID {users[0]['pid']} {int(vma.vm_start):#x}-{int(vma.vm_end):#x} "
                            "is flagged as registered but names no context",
                        )  # fmt: skip
                except exceptions.InvalidAddressException:
                    self._unknown("mapping", vma.vol.offset, "vm_area_struct only partly readable")
            expected = int(task.mm.map_count)
        except exceptions.InvalidAddressException:
            self._unknown("address space", mm, f"mapping tree of PID {users[0]['pid']} is incomplete")
            return
        if seen != expected:
            self._unknown(
                "address space", mm,
                f"PID {users[0]['pid']}: kernel counts {expected} mappings, {seen} recovered",
            )  # fmt: skip

    def _add_range(self, task: Obj, vma: Obj, pointer: int, mm: int) -> None:
        record = self._context(pointer)
        start, end = int(vma.vm_start), int(vma.vm_end)
        if record is None:
            self._unknown(
                "registered range", vma.vol.offset,
                f"PID {int(task.tgid)} {start:#x}-{end:#x} is registered, but its context is unusable",
            )  # fmt: skip
            return
        if self._low(vma.vm_mm) != mm or self._hex(mm) != record["mm"]:
            self._unknown(
                "registered range", vma.vol.offset,
                "mapping and context name different address spaces; edge withheld",
            )  # fmt: skip
            record["withheld"] = "a mapping and the context disagree about the address space"
            return
        flags = int(vma.vm_flags)
        modes = []
        if not flags & VM_NEVER_DEFINED:
            for mask, mode in (
                (VM_UFFD_MISSING, "missing"), (VM_UFFD_WP, "wp"), (self.minor_mask, "minor")
            ):  # fmt: skip
                if flags & mask:
                    modes.append(mode)
        if not modes:
            self._unknown(
                "registration mode", vma.vol.offset,
                f"{start:#x}-{end:#x}: vm_flags {flags:#x} holds no usable mode",
            )  # fmt: skip
        pages = (end - start) // self.layer.page_size
        record["ranges"].append(
            {
                "start": f"{start:#x}",
                "end": f"{end:#x}",
                "pages": pages,
                "resident_pages": self._resident(task, start, pages),
                "modes": modes or ["unknown"],
                "supplied": None,
                "vma": self._hex(vma.vol.offset),
                "evidence": [
                    self._step(task, "mm"),
                    self._step(vma, "vm_mm"),
                    self._step(vma, "vm_flags"),
                    self._step(vma, "vm_userfaultfd_ctx.ctx"),
                    self._step(self.ctx_objs[self._low(pointer)], "mm"),
                ],
            }
        )

    def _resident(self, task: Obj, start: int, pages: int) -> Optional[int]:
        """Pages mapped right now: what has been supplied so far."""
        if pages > MAX_COUNTED_PAGES:
            return None
        name = task.add_process_layer()
        if not name:
            return None
        layer = self.context.layers[name]
        size = self.layer.page_size
        return sum(layer.is_valid(start + i * size) for i in range(pages))

    def _walk_descriptors(self, task, files, users, sockets) -> None:
        owner = users[0]
        try:
            # get_fds() returns the first slot, so its own address is the array
            table = self._low(task.files.get_fds().vol.offset)
            limit = int(task.files.get_max_fds())
            references = int(task.files.count.counter)
        except exceptions.InvalidAddressException:
            self._unknown("descriptor table", files, f"PID {owner['pid']}: not readable")
            return
        if not table or limit > MAX_FDS:
            self._unknown("descriptor table", files, f"PID {owner['pid']}: implausible size {limit}")
            return
        if len(users) > references:
            # Every task takes a reference, so one of these pointers is wrong and
            # nothing says which. Naming a holder here could accuse a bystander.
            self._unknown(
                "descriptor table", files,
                f"claimed by {len(users)} threads ({', '.join(str(u['tid']) for u in users)}) but "
                f"referenced {references} time(s); its descriptors are withheld",
            )  # fmt: skip
            return
        pointer_size = self.kernel.get_type("pointer").size
        pids = {u["pid"]: u for u in reversed(users)}
        for fd in range(limit):
            slot = table + fd * pointer_size
            try:
                file_address = self._low(
                    int.from_bytes(self.layer.read(self._low(slot), pointer_size), "little")
                )
                if not file_address:
                    continue
                file = self._object("file", file_address)
                kind = self.fops.get(self._low(file.f_op))
                private = self._low(file.private_data)
            except exceptions.InvalidAddressException:
                self._unknown("descriptor", slot, f"PID {owner['pid']} fd {fd}: file not readable")
                continue
            if kind == "eventpoll_fops":
                self.epolls.setdefault(private, []).extend(
                    {"pid": u["pid"], "comm": u["comm"], "fd": fd} for u in pids.values()
                )
            elif kind == "socket_file_ops":
                self._note_socket(private, owner, fd, sockets)
            elif kind == "userfaultfd_fops":
                record = self._context(private)
                if record is None:
                    self._unknown(
                        "descriptor", file_address,
                        f"PID {owner['pid']} fd {fd} is a userfaultfd, but its context is unusable",
                    )  # fmt: skip
                    continue
                self._note_file(record, file)
                evidence = [
                    self._step(task, "files"),
                    {
                        "field": f"files_struct.fdt->fd[{fd}]",
                        "at": self._hex(slot),
                        "value": self._hex(file_address),
                    },
                    self._step(file, "f_op"),
                    self._step(file, "private_data"),
                ]
                for user in pids.values():
                    record["holders"].append(
                        {
                            **user,
                            "tid": user["pid"],
                            "fd": fd,
                            "file": self._hex(file_address),
                            "table": self._hex(files),
                            "table_shared": references > 1,
                            "evidence": evidence,
                        }
                    )

    def _note_file(self, record: Dict[str, Any], file: Obj) -> None:
        if file.has_member("f_ref"):  # 6.13+: file_ref_t, where zero means one
            count = int(file.f_ref.refcnt.counter) + 1
        else:
            count = int(file.f_count.counter)
        record["files"][self._hex(file.vol.offset)] = {"f_count": count}

    # -- descriptors in transit --------------------------------------------

    def _note_socket(self, socket_address, owner, fd, sockets) -> None:
        try:
            sock = self._object("socket", socket_address).sk
            if sock and int(sock.member("__sk_common").skc_family) == AF_UNIX:
                sockets.setdefault(self._low(sock), []).append({**owner, "fd": fd})
        except exceptions.InvalidAddressException:
            self._unknown("socket", socket_address, f"PID {owner['pid']} fd {fd}: not readable")

    def _walk_socket(self, address: int, owners: List[Dict[str, Any]]) -> None:
        """Look for userfaultfds inside messages nobody has received yet."""
        if not self.kernel.has_type("unix_skb_parms"):
            return
        try:
            queue = self._object("sock", address).sk_receive_queue
            anchor, cursor = self._low(queue.vol.offset), self._low(queue.next)
            for _ in range(MAX_LIST):
                if cursor == anchor or not cursor:
                    return
                skb = self._object("sk_buff", cursor)
                parms = self._object("unix_skb_parms", skb.cb.vol.offset)
                if parms.fp and self._readable(int(parms.fp), "scm_fp_list"):
                    fpl = parms.fp.dereference()
                    for i in range(min(max(int(fpl.count), 0), 253)):
                        self._check_in_flight(skb, parms, fpl, i, owners)
                cursor = self._low(skb.next)
        except exceptions.InvalidAddressException:
            self._unknown("socket queue", address, "receive queue only partly readable")

    def _check_in_flight(self, skb, parms, fpl, index, owners) -> None:
        file = fpl.fp[index]
        if self.fops.get(self._low(file.f_op)) != "userfaultfd_fops":
            return
        record = self._context(int(file.private_data))
        if record is None:
            return
        file = file.dereference()
        self._note_file(record, file)
        record["in_flight"].append(
            {
                "file": self._hex(file.vol.offset),
                "message": self._hex(skb.vol.offset),
                "receivers": [
                    {k: o[k] for k in ("pid", "comm", "uid", "fd", "task")} for o in owners
                ],
                "evidence": [
                    self._step(parms, "fp"),
                    {
                        "field": f"scm_fp_list.fp[{index}]",
                        "at": self._hex(fpl.fp[index].vol.offset),
                        "value": self._hex(file.vol.offset),
                    },
                    self._step(file, "f_op"),
                    self._step(file, "private_data"),
                ],
            }
        )

    # -- pass 2: who is asleep on each context -----------------------------

    def walk_queues(self) -> None:
        for address, record in self.contexts.items():
            ctx = self.ctx_objs[address]
            for queue, state in (("fault_pending_wqh", "unread"), ("fault_wqh", "read")):
                for entry in self._wait_entries(getattr(ctx, queue), queue):
                    self._add_fault(address, record, entry, queue, state)
            for entry in self._wait_entries(ctx.event_wqh, "event_wqh"):
                self._add_event(address, record, entry)
            for entry in self._wait_entries(ctx.fd_wqh, "fd_wqh"):
                try:
                    self._add_waiter(record, entry)
                except exceptions.InvalidAddressException:
                    self._unknown("waiter", entry.vol.offset, "wait entry only partly readable")

    def _uffd_wait(self, address: int, entry: Obj, queue: str) -> Optional[Obj]:
        uwq = self._container(self._low(entry.vol.offset), "userfaultfd_wait_queue", "wq")
        try:
            if self._low(uwq.ctx) == address:
                return uwq
        except exceptions.InvalidAddressException:
            pass
        self._unknown(queue, entry.vol.offset, "queue entry does not point back to its context")
        return None

    def _add_fault(self, address, record, entry, queue, state) -> None:
        uwq = self._uffd_wait(address, entry, queue)
        if uwq is None:
            return
        fault, flags = uwq.msg.arg.pagefault, int(uwq.msg.arg.pagefault.flags)
        where = int(fault.address)
        page = where & ~(self.layer.page_size - 1)
        if not any(int(r["start"], 16) <= page < int(r["end"], 16) for r in record["ranges"]):
            self._unknown(queue, uwq.vol.offset, f"fault at {where:#x} is outside every recovered range")
            return
        thread = self._sleeper(int(entry.private), entry.vol.offset)
        if thread is None:
            self._unknown(queue, uwq.vol.offset, f"thread frozen at {where:#x} could not be identified")
        record["faults"].append(
            {
                "address": f"{where:#x}",
                "access": "write" if flags & UFFD_FAULT_WRITE else "read",
                "reason": "wp" if flags & UFFD_FAULT_WP
                else "minor" if flags & UFFD_FAULT_MINOR else "missing",
                "state": state,
                "thread": thread,
                "evidence": [
                    {
                        "field": f"userfaultfd_ctx.{queue} entry",
                        "at": self._hex(uwq.ctx.vol.offset),
                        "value": self._hex(address),
                    },
                    self._step(entry, "private"),
                    self._step(uwq, "msg.arg.pagefault.address"),
                ],
            }
        )  # fmt: skip

    def _add_event(self, address, record, entry) -> None:
        uwq = self._uffd_wait(address, entry, "event_wqh")
        if uwq is not None:
            event = int(uwq.msg.event)
            record["events"].append(
                {
                    "event": UFFD_EVENTS.get(event, f"{event:#x}"),
                    "thread": self._sleeper(int(entry.private), entry.vol.offset),
                    "evidence": [self._step(entry, "private")],
                }
            )

    def _add_waiter(self, record: Dict[str, Any], entry: Obj) -> None:
        """A thread asleep until this userfaultfd has something to report."""
        via = self.wakers.get(self._low(entry.func))
        files = {int(f, 16) & self.layer.address_mask for f in record["files"]}
        base = [self._step(entry, "func"), self._step(entry, "private")]
        found: List[Tuple[Optional[Dict[str, Any]], List[Dict[str, str]]]] = []

        if via == "read":
            found.append((self._sleeper(int(entry.private), entry.vol.offset), base))
        elif via == "poll":
            slot = self._container(self._low(entry.vol.offset), "poll_table_entry", "wait")
            if self._low(slot.filp) in files:
                pwq = self._object("poll_wqueues", self._low(entry.private))
                steps = base + [self._step(slot, "filp"), self._step(pwq, "polling_task")]
                found.append((self._sleeper(int(pwq.polling_task), pwq.vol.offset), steps))
        elif via == "epoll":
            hook = self._container(self._low(entry.vol.offset), "eppoll_entry", "wait")
            item = hook.base.dereference()
            if self._low(item.ffd.file) in files:
                steps = base + [
                    self._step(hook, "base"),
                    self._step(item, "ffd.file"),
                    self._step(item, "ep"),
                ]
                ep = item.ep.dereference()
                for sleeper in self._wait_entries(ep.wq, "epoll wait queue"):
                    thread = self._sleeper(int(sleeper.private), sleeper.vol.offset)
                    found.append((thread, steps + [self._step(sleeper, "private")]))
                if not found:
                    record["waiters"].append(
                        {
                            "via": "epoll",
                            "thread": None,
                            "armed_by": self.epolls.get(self._low(item.ep), []),
                            "evidence": steps,
                        }
                    )
                    return
        if not found or found[0][0] is None:
            names = self.kernel.get_symbols_by_absolute_location(int(entry.func))
            label = names[0].split(constants.BANG)[-1] if names else self._hex(int(entry.func))
            self._unknown("waiter", entry.vol.offset, f"could not resolve a thread behind {label}")
            return
        for thread, evidence in found:
            if thread:
                record["waiters"].append({"via": via, "thread": thread, "evidence": evidence})

    # -- pass 3: reconcile and state only what follows ---------------------

    def finish(self) -> None:
        by_mm: Dict[str, List[Dict[str, Any]]] = {}
        for address, info in self.tasks.items():
            if not info["in_task_list"]:
                continue
            mm = self.task_objs[address].mm
            if mm and info["pid"] not in [t["pid"] for t in by_mm.get(self._hex(int(mm)), [])]:
                by_mm.setdefault(self._hex(int(mm)), []).append(info)

        for record in self.contexts.values():
            record["targets"] = [] if record["withheld"] else by_mm.get(record["mm"], [])
            record["ranges"].sort(key=lambda r: int(r["start"], 16))
            record["accounting"] = self._account(record)
            self._withhold_contradictions(record)
            waiting = {}
            for waiter in record["waiters"]:
                if waiter["thread"]:
                    waiting.setdefault(waiter["thread"]["pid"], waiter["via"])
            for holder in record["holders"]:
                via = waiting.get(holder["pid"])
                holder["role"] = "waiting" if via else "potential"
                holder["waiting_via"] = via
            record["relation"] = self._relation(record)
            record["summary"] = self._summary(record)

    # -- optional: where the supplied bytes came from ----------------------

    def _user_pages(self, task: Obj) -> Iterable[Tuple[int, str, int]]:
        """(virtual address, layer name, frame offset) of every present user page."""
        name = task.add_process_layer()
        if not name:
            return
        size = self.layer.page_size
        for start, length, frame, _, below in self.context.layers[name].mapping(
            0, 1 << 47, ignore_errors=True
        ):
            for step in range(0, length, size):
                yield start + step, below, frame + step

    def trace_pages(self) -> None:
        """Search every process for the bytes of each supplied page.

        A handler supplies a page by having the kernel copy it out of its own
        memory, so the original often survives there. Equal bytes prove equal
        content, not who copied whom, and the result is worded accordingly. All
        other processes are searched too: a match only points at the handler if
        nobody else has the same page.
        """
        size = self.layer.page_size
        wanted: Dict[bytes, List[Tuple[Dict[str, Any], int, int]]] = {}
        for record in self.contexts.values():
            owners = {t["pid"] for t in record["targets"]}
            for r in record["ranges"]:
                r["supplied"] = []
                task = next((t for t, users in self.spaces if owners & {u["pid"] for u in users}), None)
                if task is None or r["resident_pages"] is None:
                    r["supplied"] = None
                    continue
                layer = self.context.layers[task.add_process_layer()]
                for address in range(int(r["start"], 16), int(r["end"], 16), size):
                    if not layer.is_valid(address, size):
                        continue
                    data = layer.read(address, size)
                    page = {
                        "address": f"{address:#x}",
                        "sha256": hashlib.sha256(data).hexdigest(),
                        "zero": not any(data),
                        "copies": [],
                    }
                    r["supplied"].append(page)
                    if not page["zero"]:
                        wanted.setdefault(data, []).append((page, min(owners), address))
        if not wanted:
            return
        frames: Dict[Tuple[str, int], Optional[bytes]] = {}  # shared frames are read once
        for task, users in self.spaces:
            try:
                for address, below, frame in self._user_pages(task):
                    if (below, frame) not in frames:
                        try:
                            data = self.context.layers[below].read(frame, size)
                        except exceptions.InvalidAddressException:
                            data = b""
                        frames[(below, frame)] = data if data in wanted else None
                    found = frames[(below, frame)]
                    for page, owner, own_address in wanted[found] if found else ():
                        if address == own_address and owner in {u["pid"] for u in users}:
                            continue  # the supplied page itself
                        page["copies"].append(
                            {
                                "pid": users[0]["pid"],
                                "comm": users[0]["comm"],
                                "address": f"{address:#x}",
                                "frame": f"{frame:#x}",
                            }
                        )
            except exceptions.InvalidAddressException:
                self._unknown("page search", task.vol.offset, f"PID {users[0]['pid']}: search incomplete")
        for record in self.contexts.values():
            holders = {h["pid"] for h in record["holders"]}
            for r in record["ranges"]:
                for page in r["supplied"] or []:
                    pids = {c["pid"] for c in page["copies"]}
                    page["origin"] = (
                        "zero" if page["zero"]
                        else "no-copy" if not pids
                        else "holder" if pids <= holders
                        else "elsewhere" if not pids & holders
                        else "ambiguous"
                    )  # fmt: skip

    def supplied_bytes(self, record: Dict[str, Any]) -> Iterable[Tuple[str, bytes]]:
        """Resident contents of each registered range, one run of pages at a time."""
        owners = {t["pid"] for t in record["targets"]}
        task = next((t for t, users in self.spaces if owners & {u["pid"] for u in users}), None)
        name = task.add_process_layer() if task is not None else None
        if not name:
            return
        layer, size = self.context.layers[name], self.layer.page_size
        for r in record["ranges"]:
            begin, data = 0, b""
            for address in range(int(r["start"], 16), int(r["end"], 16) + size, size):
                if address < int(r["end"], 16) and layer.is_valid(address, size):
                    begin = begin if data else address
                    data += layer.read(address, size)
                elif data:
                    yield f"pid.{min(owners)}.uffd.{begin:#x}.dmp", data
                    data = b""

    def _account(self, record: Dict[str, Any]) -> Dict[str, Any]:
        """Compare the kernel's reference counts with the references found.

        file:    one per descriptor slot, one per queued message, and one held
                 by each thread asleep in read/poll through a shared table.
        context: one for its open file, one per suspended fault or event.
        """
        shared = {h["pid"] for h in record["holders"] if h["table_shared"]}
        slots = {(h["table"], h["fd"]) for h in record["holders"]}
        asleep = [
            w for w in record["waiters"]
            if w["via"] in ("read", "poll") and w["thread"] and w["thread"]["pid"] in shared
        ]  # fmt: skip
        found_file = len(slots) + len(record["in_flight"]) + len(asleep)
        kernel_file = sum(f["f_count"] for f in record["files"].values()) if record["files"] else None
        found_ctx = len(record["files"]) + len(record["faults"]) + len(record["events"])
        return {
            "file_refs_kernel": kernel_file,
            "file_refs_found": found_file,
            "context_refs_kernel": record["refcount"],
            "context_refs_found": found_ctx,
            "complete": kernel_file == found_file and record["refcount"] == found_ctx,
        }

    def _withhold_contradictions(self, record: Dict[str, Any]) -> None:
        """Finding more references than the kernel counts proves a bad pointer.

        The kernel opens exactly one file per context and counts every reference
        to it, so an excess cannot be a race or a miss. It cannot be decided from
        the image which reference is the false one, so none of them is stated.
        """
        counts = record["accounting"]
        why = None
        if len(record["files"]) > 1:
            why = f"{len(record['files'])} open files claim this context; the kernel creates one"
        elif counts["file_refs_found"] > (counts["file_refs_kernel"] or 0):
            why = (
                f"{counts['file_refs_found']} references found to a file the kernel "
                f"counts {counts['file_refs_kernel'] or 0} for"
            )
        if why:
            record["withheld"] = why
            claims = [f"PID {h['pid']} fd {h['fd']}" for h in record["holders"]]
            self._unknown(
                "holder", int(record["address"], 16), f"{why}; withheld: {', '.join(claims) or 'none'}"
            )
            record["holders"], record["in_flight"] = [], []

    @staticmethod
    def _relation(record: Dict[str, Any]) -> str:
        targets = {t["pid"] for t in record["targets"]}
        holders = {h["pid"] for h in record["holders"]}
        if record["withheld"]:
            return "contradictory"
        if not holders:
            return "in-flight" if record["in_flight"] else "no-visible-holder"
        if holders <= targets:
            return "same-process"
        return "shared" if holders & targets else "cross-process"

    @staticmethod
    def _summary(record: Dict[str, Any]) -> str:
        def names(items):
            return ", ".join(dict.fromkeys(f"{i['comm']} ({i['pid']})" for i in items))

        target = names(record["targets"]) or "an address space with no live task"
        if not record["ranges"]:
            target += " (no range registered)"
        outside = [
            h for h in record["holders"] if h["pid"] not in {t["pid"] for t in record["targets"]}
        ]
        relation = record["relation"]
        if relation == "cross-process":
            # "only" is a claim about every reference, so it needs the full count
            only = "only " if record["accounting"]["complete"] else ""
            text = f"Page faults of {target} can be answered {only}from outside, by {names(outside)}"
        elif relation == "shared":
            text = f"Page faults of {target} can be answered by itself and by {names(outside)}"
        elif relation == "same-process":
            text = f"{target} can answer its own page faults"
        elif relation == "in-flight":
            receivers = [r for f in record["in_flight"] for r in f["receivers"]]
            text = (
                f"Page faults of {target} are controlled by a descriptor inside an unread "
                f"message, receivable by {names(receivers)}"
            )
        elif relation == "contradictory":
            text = f"Page faults of {target} are registered, but the evidence conflicts"
        else:
            text = f"Page faults of {target} are registered, but no holder was found"
        if record["faults"]:
            count = len(record["faults"])
            text += f"; {count} thread{'s' * (count > 1)} frozen on a fault"
        return text


class FaultLine(interfaces.plugins.PluginInterface):
    """Shows which processes can control the page faults of others (userfaultfd)."""

    _required_framework_version = (2, 0, 0)
    _version = (1, 1, 0)

    @classmethod
    def get_requirements(cls) -> List[interfaces.configuration.RequirementInterface]:
        return [
            requirements.ModuleRequirement(
                name="kernel", description="Linux kernel", architectures=["Intel64"]
            ),
            requirements.VersionRequirement(
                name="pslist", component=pslist.PsList, version=(4, 0, 0)
            ),
            requirements.ListRequirement(
                name="pid",
                description="Only contexts in which one of these processes takes part",
                element_type=int,
                optional=True,
            ),
            requirements.BooleanRequirement(
                name="pages",
                description="Search every process for the contents of each supplied page",
                default=False,
                optional=True,
            ),
            requirements.BooleanRequirement(
                name="dump",
                description="Save the contents of the registered ranges to files",
                default=False,
                optional=True,
            ),
            requirements.BooleanRequirement(
                name="graph",
                description="Also write the full evidence graph to faultline.json",
                default=False,
                optional=True,
            ),
        ]

    @classmethod
    def build_graph(
        cls, context: interfaces.context.ContextInterface, module_name: str, pages: bool = False
    ) -> Dict[str, Any]:
        """The canonical result; the table and the JSON are both views of it."""
        return cls._describe(cls._walk(context, module_name, pages))

    @staticmethod
    def _walk(context, module_name: str, pages: bool) -> _Walker:
        walker = _Walker(context, module_name)
        walker.walk_tasks()
        walker.walk_queues()
        walker.finish()
        if pages:
            walker.trace_pages()
        return walker

    @classmethod
    def _describe(cls, walker: _Walker) -> Dict[str, Any]:
        contexts = sorted(walker.contexts.values(), key=lambda r: int(r["address"], 16))
        return {
            "schema": SCHEMA,
            "plugin_version": ".".join(map(str, cls._version)),
            "volatility_version": constants.PACKAGE_VERSION,
            "kernel_release": walker.release,
            "tasks_examined": len(walker.tasks),
            "contexts": contexts,
            "unknowns": walker.unknowns,
        }

    @staticmethod
    def _involves(record: Dict[str, Any], pids: List[int]) -> bool:
        people = record["targets"] + record["holders"]
        people += [r for f in record["in_flight"] for r in f["receivers"]]
        return any(p["pid"] in pids for p in people)

    @staticmethod
    def _origin(page: Dict[str, Any]) -> str:
        where = ", ".join(f"{c['comm']} ({c['pid']}) at {c['address']}" for c in page["copies"][:4])
        if len(page["copies"]) > 4:
            where += f" and {len(page['copies']) - 4} more"
        return {
            "zero": "empty page; nothing to trace",
            "no-copy": "no other process has these bytes",
            "holder": f"same bytes in {where}, and in no process outside its holders",
            "elsewhere": f"same bytes in {where}, which holds no descriptor",
            "ambiguous": f"same bytes in several processes: {where}",
        }[page["origin"]]

    def _generator(self, graph: Dict[str, Any]):
        na = renderers.NotApplicableValue()

        def row(depth, role, obj, finding, who=None, fd=None, start=None, end=None, mode=None):
            who = who or {}
            return depth, (
                role,
                who.get("pid", na),
                who.get("tid", na),
                who.get("comm", na),
                na if fd is None else fd,
                na if start is None else format_hints.Hex(int(start, 16)),
                na if end is None else format_hints.Hex(int(end, 16)),
                mode or na,
                finding,
                format_hints.Hex(int(obj, 16)) if obj else na,
            )

        for c in graph["contexts"]:
            yield row(0, "context", c["address"], c["summary"], mode=c["relation"])
            for t in c["targets"]:
                yield row(1, "target", t["task"], "owns the registered memory", t)
            for r in c["ranges"]:
                resident = "?" if r["resident_pages"] is None else r["resident_pages"]
                yield row(1, "range", r["vma"], f"{resident} of {r['pages']} pages present",
                          start=r["start"], end=r["end"], mode="+".join(r["modes"]))  # fmt: skip
                for page in r["supplied"] or []:
                    yield row(2, "page", None, self._origin(page), (page["copies"] or [None])[0],
                              start=page["address"], mode=page["origin"])  # fmt: skip
            for h in c["holders"]:
                text = "potential handler"
                if h["waiting_via"]:
                    text = f"waiting for faults in {SLEEPS_IN[h['waiting_via']]}"
                yield row(1, "holder", h["file"], text, h, fd=h["fd"])
            for f in c["in_flight"]:
                for r in f["receivers"]:
                    yield row(1, "in-flight", f["file"], "descriptor in unread message on this socket",
                              {**r, "tid": r["pid"]}, fd=r["fd"])  # fmt: skip
            for w in c["waiters"]:
                if w["thread"]:
                    yield row(1, "waiter", w["thread"]["task"], f"asleep in {SLEEPS_IN[w['via']]}", w["thread"])
                else:
                    armed = ", ".join(f"{a['comm']} ({a['pid']}) fd {a['fd']}" for a in w["armed_by"])
                    yield row(1, "waiter", None, f"watched by epoll of {armed or 'unknown'}; none asleep")
            for f in c["faults"]:
                text = "frozen; fault was read but not answered" if f["state"] == "read" \
                    else "frozen; nobody has read the fault"  # fmt: skip
                yield row(1, "fault", f["thread"] and f["thread"]["task"], text, f["thread"],
                          start=f["address"], mode=f"{f['reason']} {f['access']}")  # fmt: skip
            for e in c["events"]:
                yield row(1, "event", e["thread"] and e["thread"]["task"],
                          f"blocked until {e['event']} event is read", e["thread"])  # fmt: skip
            a = c["accounting"]
            kernel_file = "?" if a["file_refs_kernel"] is None else a["file_refs_kernel"]
            text = (
                f"file {a['file_refs_found']}/{kernel_file}, "
                f"context {a['context_refs_found']}/{a['context_refs_kernel']} references explained"
            )
            yield row(1, "check", None, text, mode="complete" if a["complete"] else "incomplete")
        for u in graph["unknowns"]:
            yield row(0, "unknown", u["address"], f"{u['what']}: {u['why']}")

    def run(self) -> renderers.TreeGrid:
        walker = self._walk(self.context, self.config["kernel"], bool(self.config.get("pages")))
        graph = self._describe(walker)
        pids = self.config.get("pid")
        if pids:
            graph["contexts"] = [c for c in graph["contexts"] if self._involves(c, pids)]
        if self.config.get("dump"):
            for record in graph["contexts"]:
                for name, data in walker.supplied_bytes(record):
                    with self.open(name) as handle:
                        handle.write(data)
        if self.config.get("graph"):
            with self.open("faultline.json") as handle:
                handle.write((json.dumps(graph, indent=1) + "\n").encode())
        return renderers.TreeGrid(
            [
                ("Role", str),
                ("PID", int),
                ("TID", int),
                ("Process", str),
                ("FD", int),
                ("Start", format_hints.Hex),
                ("End", format_hints.Hex),
                ("Mode", str),
                ("Finding", str),
                ("Object", format_hints.Hex),
            ],
            self._generator(graph),
        )
