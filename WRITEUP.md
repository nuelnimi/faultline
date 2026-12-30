# FaultLine: who can supply another process's memory

Entry to the 2026 Volatility Plugin Contest. One plugin, `linux.faultline.FaultLine`, tested with Volatility 2.28.2.

## The gap

`userfaultfd(2)` lets a process register part of its address space so that page faults there are reported on a file descriptor. The faulting thread sleeps until whoever holds that descriptor supplies the page. The holder does not have to be the same process: the descriptor can cross a Unix socket, and the creator can then close its own copy.

An investigator who meets this in a memory image has a hard question, "who decides what this process reads?", and the usual views do not answer it. This is what Volatility 2.28.2 shows for the target process in the headline sample, where another process holds the only descriptor:

| Existing plugin | What it shows for the target |
|---|---|
| `linux.lsof` | Three descriptors, all the terminal |
| `linux.proc.Maps` | An ordinary `rw-` anonymous mapping |
| `linux.malfind`, `linux.ptrace` | Nothing |
| `linux.pscallstack` | One thread is inside `handle_userfault`, so it is stuck, but not on whom |

For the process in control, `linux.lsof` shows a descriptor called `anon_inode:[317]`. It does not say that this is a userfaultfd, whose memory it governs, or what was put there.

A search of the Volatility 2.28.2 source and of public GitHub code on 30 December 2026 found no plugin that reads userfaultfd state.

It matters for two reasons. userfaultfd is a known tool in kernel exploitation, because it can hold a thread still in the middle of a copy; that is why Linux restricts it for unprivileged users (`vm.unprivileged_userfaultfd`). It is also in everyday use for live migration, sandboxes and garbage collection. An analyst therefore needs the exact relationship, with its evidence, and not an alert.

## Who uses it, and when

The user is an incident responder or malware analyst with a Linux memory image and a process that does not make sense: a thread that never wakes, or a program that acted on data nobody can account for. FaultLine names the process that can supply that data, so the analyst knows where to look next. From there the usual plugins apply to that PID, `--dump` saves the registered memory for other tools, and the listed addresses go in the report as evidence. When the relationship is a legitimate one, such as a migration, the same evidence lets the analyst rule it out.

Tool builders can use the result too. `--graph` writes it as JSON with a `schema` version, which is how the explorer in `site/` reads it.

## What FaultLine recovers

For the headline sample:

```
context  cross-process   Page faults of victim-app (135) can be answered only from outside, by remote-pager (134); 1 thread frozen on a fault
* target   135  victim-app     owns the registered memory
* range    0x7f5410ebb000 - 0x7f5410ecb000   missing   3 of 16 pages present
** page    0x7f5410ebb000   holder   same bytes in remote-pager (134) at 0x1014000, and in no process outside its holders
** page    0x7f5410ebc000   holder   same bytes in remote-pager (134) at 0x1015000, and in no process outside its holders
** page    0x7f5410ebd000   holder   same bytes in remote-pager (134) at 0x1016000, and in no process outside its holders
* holder   134  remote-pager   fd 4   waiting for faults in read()
* waiter   134  remote-pager   asleep in read()
* fault    135/136  fault-thread   0x7f5410ebe000   frozen; fault was read but not answered
* check    complete   file 1/1, context 2/2 references explained
```

It works by following four independent routes to the same kernel object, the `userfaultfd_ctx`:

1. **Target.** `task_struct` → `mm_struct` → `vm_area_struct` → `vm_userfaultfd_ctx`, checked against the context's own `mm`.
2. **Holders.** `task_struct` → `files_struct` → `file` → `private_data`. A file counts only if its `f_op` is the kernel's `userfaultfd_fops`; names are never matched.
3. **Threads asleep on it now.** The context has four wait queues. Two list the threads frozen on a fault, with the address, split by whether the fault has been read. One lists whoever is waiting for the next fault, through `read()`, `poll()` or `epoll_wait()`.
4. **Descriptors in transit.** Unread Unix-socket messages (`sk_buff` → `scm_fp_list`). Here no process has the descriptor open, yet whoever reads the message takes control.

Route 3 is what separates "has the descriptor" from "is waiting to use it". Without it every holder would only be a potential handler.

## What was supplied, and from where

Knowing who controls a process's memory leads to the next question: what did they put there? With `--pages`, FaultLine takes every page that has arrived in a registered range and searches all processes for the same 4,096 bytes. A handler supplies a page by having the kernel copy it out of its own memory, so the original often survives there. In the headline sample all three supplied pages are still in `remote-pager`, and in no other process.

The search covers every process on purpose. If the same bytes are also in a process that holds no descriptor, the page is called ambiguous and points at nobody. Empty pages are never traced. Equal bytes show where the content is, not who copied it, and the output says no more than that. `--dump` saves the pages for YARA, a disassembler or a hash lookup.

## Two ideas worth reusing

**Let the kernel say whether the answer is complete.** `file.f_count` and `userfaultfd_ctx.refcount` are the kernel's own tallies. FaultLine explains each reference (descriptor slots, queued messages, threads sleeping through a shared table, suspended faults) and prints found against counted. If the numbers agree, no holder was missed. If too few were found, the result is marked incomplete and its summary no longer says "only". If too many were found, a pointer must be false, so the holders are withheld.

**Check a sleeping thread against its own stack.** A wait-queue entry names a thread by pointer. A damaged pointer can name a different real process, which would accuse a bystander. The entry normally lives on the sleeping thread's kernel stack, so FaultLine names a thread only if that thread owns the stack the entry is on.

Anything unreadable or contradictory becomes an `unknown` row. This includes tasks that Volatility's process listing skips without comment.

## Validation

**Samples.** A harmless C program runs as the only userland of a VM with no network and no disk. It sets up the situations below, then prints ground truth from the running kernel: `/proc/PID/fd`, `fdinfo`, `smaps` flags, `wchan`, and `kcmp(2)` to prove which descriptors are the same open file. QEMU then stops the CPUs and copies RAM, so each image is one consistent instant. The plugin sees only the image.

| Fixture | Situation | Result |
|---|---|---|
| A | Ordinary processes with eventfd, timerfd and epoll | Nothing reported |
| B | A process that handles its own faults, waiting in `poll()` | Correct |
| C | Separate handler, target's own descriptor open (matrix) or closed (headline) | Correct |
| D | Three ranges in three modes on one context, from `/dev/userfaultfd`; an unread fault | Correct |
| E | Creator closed its descriptor; two others hold it, one of them twice | Correct |
| F | Ordinary post-copy restore, waiting in `epoll_wait()` | Correct, not called malicious |
| H | The only reference is inside an unread message | Correct |
| G | Damaged images | See below |

**Accuracy.** `tests/compare.py` checks eleven classes of fact, including exact ranges, modes, resident pages, descriptor numbers, fault addresses, and the source address of every supplied page. Each page is filled with different content. One is changed by its owner after it arrives and must not be traced, and one is supplied empty.

| Image | Kernel | Facts | Missed | False |
|---|---|---|---|---|
| headline | 6.12.117 | 11 | 0 | 0 |
| matrix | 6.12.117 | 60 | 0 | 0 |
| matrix-6.1 | 6.1.176 | 60 | 0 | 0 |
| negative | 6.12.117 | 0 | 0 | 0 |

The two kernels lay out `struct file` and `userfaultfd_ctx` differently and use a different bit for minor mode. The plugin takes offsets from symbols. Its constants are the stable user-space ABI, a few `vm_flags` and task bits, and the x86-64 stack size, each noted in the source.

**Damage.** `tests/fault_injection.py` takes every field cited as evidence and damages it in four ways: zeroed, random, redirected to another live object, and its page missing. That is 736 runs over three images. After each run the plugin must not crash, state a relationship that is not in the clean result, or lose one without saying so.

| Damage | Runs | Reported as damaged | No effect on the result | Crashed | Invented | Hidden |
|---|---|---|---|---|---|---|
| Zeroed | 184 | 174 | 10 | 0 | 0 | 0 |
| Random | 184 | 182 | 2 | 0 | 0 | 0 |
| Redirected | 184 | 182 | 2 | 0 | 0 | 0 |
| Missing page | 184 | 184 | 0 | 0 | 0 | 0 |

`tests/page_tracing.py` attacks the page search. For each of the 35 traced pages it changes one byte of the source, removes the source page, and plants the same bytes in an unrelated process. In all 105 cases the trace was withdrawn or marked ambiguous, as it should be.

The fault-injection test shaped the plugin. An early version hid 31 losses and invented 34 relationships in 340 runs, and the checks described above came from those failures. The final figures are therefore from tests used during development, not from a blind trial.

**Speed.** 6 to 10 seconds for a 128 MiB image on an Apple M1, including the page search. The first run with a new symbol table takes longer, up to about a minute on a busy machine, because Volatility prepares its cache.

## Limits

- Tested on x86-64 Debian kernels 6.1 and 6.12 only. Minor-mode bits are mapped for 5.13 onwards from kernel source; kernels other than these two are untested.
- The samples are small, quiet VMs captured while paused. A live acquisition of a busy host will have more inconsistencies. The plugin should report them, but only simulated damage has been measured, one field at a time.
- Descriptors registered with io_uring, or inside a socket that is itself in transit, are not followed. They would show as an incomplete reference count.
- Resident pages are not counted for ranges above 256 MiB.
- A page can be traced only while its source is still in memory and neither copy has changed. Common content, such as a page from a shared library, will usually be ambiguous.
- An image cannot show who created a descriptor, how it was passed, or who performed a copy.

## Reproduce it

`./demo.sh --all` repeats every accuracy figure. For the damage figures, run `.venv/bin/python tests/fault_injection.py samples/matrix.raw` and `tests/page_tracing.py` in the same way, and repeat for `headline` and `matrix-6.1`.

To rebuild the samples you need QEMU and `pip install ziglang`. Take the two kernels from Debian and run `tools/capture_all.sh VMLINUZ_6_12 VMLINUZ_6_1`. Addresses and PIDs will differ, because address randomisation is left on.

| Input | Package | SHA-256 |
|---|---|---|
| Kernel 6.12 | `linux-image-6.12.117+deb13-cloud-amd64_6.12.117-1` | `e9893e5295d0549b8852611f12a4b8b5f6cc4b8128dcc2086b9847793b904ab7` |
| Its symbols | `linux-image-6.12.117+deb13-cloud-amd64-dbg_6.12.117-1` | `434b2a89fb13c039960e862fabc7a22e8356ce2dd80fb6b7298438235970c5ef` |
| Kernel 6.1 | `linux-image-6.1.0-50-cloud-amd64_6.1.176-1` | `efe19f605b6f54a8352e68d85a629abb2d30b72a085faef603a9152590baa791` |
| Its symbols | `linux-image-6.1.0-50-cloud-amd64-dbg_6.1.176-1` | `4657321b206b13f95d21d23c4644636f14b2acfaeed9375a4b5e200fe1a9c0d9` |

Symbol tables were made with `dwarf2json linux --elf vmlinux`, dwarf2json commit `9f14607e0d33`.

## Why it should win

It answers a question that Volatility cannot answer today, it recovers what was supplied as well as who could supply it, and it says how far its own answer can be trusted. Each relationship comes with the addresses that prove it, the kernel's own counters show whether anything is missing, and the samples, ground truth and damage tests are included so that anyone can check.

## References

- [Linux userfaultfd documentation](https://docs.kernel.org/admin-guide/mm/userfaultfd.html)
- [userfaultfd(2)](https://man7.org/linux/man-pages/man2/userfaultfd.2.html)
- Kernel source, `fs/userfaultfd.c`, versions 6.1.176 and 6.12.117
