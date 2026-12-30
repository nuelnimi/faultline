// SPDX-License-Identifier: MIT
/*
 * FaultLine fixtures. Runs as PID 1 of a disposable, network-less VM, builds
 * harmless userfaultfd situations, then prints ground truth and goes to sleep
 * so the host can pause the VM and copy its RAM.
 *
 * There are two independent kinds of ground truth, both on the serial console:
 *   intent  what each fixture asked for (scenario, range, mode)
 *   kernel  what the running kernel reports through /proc and kcmp(2)
 * Neither is available to the plugin, which sees only the RAM image.
 *
 *   fl.set=headline | matrix | none     (kernel command line)
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/kcmp.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/timerfd.h>
#include <sys/wait.h>
#include <unistd.h>

#define PG 4096UL

static void die(const char *what)
{
	dprintf(1, "FL|{\"kind\":\"error\",\"pid\":%d,\"what\":\"%s\",\"errno\":%d}\n",
		getpid(), what, errno);
	_exit(1);
}

static void say(const char *fmt, ...)
{
	char b[900];
	int n = snprintf(b, sizeof b, "FL|");
	va_list ap;
	va_start(ap, fmt);
	n += vsnprintf(b + n, sizeof b - n - 1, fmt, ap);
	va_end(ap);
	b[n++] = '\n';
	if (write(1, b, n) < 0) _exit(2);
}

static void name(const char *n) { prctl(PR_SET_NAME, n); }
static void forever(void) { for (;;) pause(); }

/* ---- userfaultfd helpers ------------------------------------------------ */

static void api(int fd, uint64_t features)
{
	struct uffdio_api a = { .api = UFFD_API, .features = features };
	if (ioctl(fd, UFFDIO_API, &a)) die("UFFDIO_API");
}

static int uffd_new(uint64_t features, int flags)
{
	int fd = syscall(SYS_userfaultfd, O_CLOEXEC | flags);
	if (fd < 0) die("userfaultfd");
	api(fd, features);
	return fd;
}

/* Same object, created through /dev/userfaultfd instead of the syscall. */
static int uffd_new_dev(uint64_t features)
{
	int dev = open("/dev/userfaultfd", O_RDWR | O_CLOEXEC);
	if (dev < 0) return uffd_new(features, 0);
	int fd = ioctl(dev, USERFAULTFD_IOC_NEW, O_CLOEXEC);
	close(dev);
	if (fd < 0) die("USERFAULTFD_IOC_NEW");
	api(fd, features);
	return fd;
}

static void reg(const char *sc, int fd, char *p, size_t len, uint64_t mode)
{
	struct uffdio_register r = { .range = { (uintptr_t)p, len }, .mode = mode };
	if (ioctl(fd, UFFDIO_REGISTER, &r)) die("UFFDIO_REGISTER");
	say("{\"kind\":\"intent\",\"scenario\":\"%s\",\"target_pid\":%d,\"start\":%lu,"
	    "\"end\":%lu,\"missing\":%d,\"wp\":%d,\"minor\":%d}", sc, getpid(),
	    (unsigned long)p, (unsigned long)p + len,
	    !!(mode & UFFDIO_REGISTER_MODE_MISSING), !!(mode & UFFDIO_REGISTER_MODE_WP),
	    !!(mode & UFFDIO_REGISTER_MODE_MINOR));
}

/* PROT_NONE guard pages keep the kernel from merging neighbouring mappings. */
static char *region(int pages)
{
	char *p = mmap(0, (pages + 2) * PG, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (p == MAP_FAILED || mprotect(p + PG, pages * PG, PROT_READ | PROT_WRITE)) die("mmap");
	return p + PG;
}

static uint64_t next_fault(int fd)
{
	struct uffd_msg m;
	if (read(fd, &m, sizeof m) != sizeof m) die("read uffd");
	if (m.event != UFFD_EVENT_PAGEFAULT) die("unexpected event");
	return m.arg.pagefault.address & ~(PG - 1);
}

/* The handler's own store of page contents, as a pager or restorer keeps one.
 * Every page is different: a line of text, then a sequence seeded by the
 * handler's PID and the address. */
static char store[16][4096] __attribute__((aligned(4096)));

static void serve(int fd, uint64_t addr)
{
	static int next;
	char me[16];
	if (next == 16) die("store full");
	char *page = store[next++];
	uint64_t x = (addr ^ (uint64_t)getpid() << 48) | 1;
	for (size_t i = 0; i < PG / 8; i++) {
		x ^= x << 13; x ^= x >> 7; x ^= x << 17;
		((uint64_t *)page)[i] = x;
	}
	prctl(PR_GET_NAME, me);
	snprintf(page, 128, "This page of 0x%lx was written by %s, PID %d.",
		 (unsigned long)addr, me, getpid());
	struct uffdio_copy c = { .dst = addr, .src = (uintptr_t)page, .len = PG };
	if (ioctl(fd, UFFDIO_COPY, &c)) die("UFFDIO_COPY");
	say("{\"kind\":\"supplied\",\"pid\":%d,\"address\":%lu,\"source\":%lu}",
	    getpid(), (unsigned long)addr, (unsigned long)(uintptr_t)page);
}

static void serve_zero(int fd, uint64_t addr)
{
	struct uffdio_zeropage z = { .range = { addr, PG } };
	if (ioctl(fd, UFFDIO_ZEROPAGE, &z)) die("UFFDIO_ZEROPAGE");
	say("{\"kind\":\"zeroed\",\"pid\":%d,\"address\":%lu}", getpid(), (unsigned long)addr);
}

static void send_fd(int sock, int fd)
{
	char x = 'f', cb[CMSG_SPACE(sizeof(int))] = { 0 };
	struct iovec io = { &x, 1 };
	struct msghdr m = { .msg_iov = &io, .msg_iovlen = 1, .msg_control = cb,
			    .msg_controllen = sizeof cb };
	struct cmsghdr *c = CMSG_FIRSTHDR(&m);
	c->cmsg_level = SOL_SOCKET;
	c->cmsg_type = SCM_RIGHTS;
	c->cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(c), &fd, sizeof fd);
	if (sendmsg(sock, &m, 0) != 1) die("sendmsg");
}

static int recv_fd(int sock)
{
	char x, cb[CMSG_SPACE(sizeof(int))];
	struct iovec io = { &x, 1 };
	struct msghdr m = { .msg_iov = &io, .msg_iovlen = 1, .msg_control = cb,
			    .msg_controllen = sizeof cb };
	int fd;
	if (recvmsg(sock, &m, 0) != 1) die("recvmsg");
	memcpy(&fd, CMSG_DATA(CMSG_FIRSTHDR(&m)), sizeof fd);
	return fd;
}

struct touch { char *p; int from, to, alter; };

/* Serves everything queued on a non-blocking descriptor. The first `zeros`
 * pages are supplied as zero pages, which carry no trace of who sent them. */
static void drain(int fd, int zeros)
{
	static int done;
	struct uffd_msg m;
	while (read(fd, &m, sizeof m) == sizeof m)
		(done++ < zeros ? serve_zero : serve)(fd, m.arg.pagefault.address & ~(PG - 1));
	if (errno != EAGAIN) die("drain");
}

/* Reads one byte per page; stops for good at the first unserved page. */
static void *toucher(void *arg)
{
	struct touch *t = arg;
	name("fault-thread");
	for (int i = t->from; i <= t->to; i++) (void)*(volatile char *)(t->p + i * PG);
	if (t->alter) {		/* the target changes a page after receiving it */
		t->p[t->from * PG + 2000] ^= 1;
		say("{\"kind\":\"altered\",\"pid\":%d,\"address\":%lu}", getpid(),
		    (unsigned long)t->p + t->from * PG);
	}
	forever();
	return 0;
}

static void touch(char *p, int from, int to, int alter)
{
	pthread_t th;
	struct touch *t = malloc(sizeof *t);
	*t = (struct touch){ p, from, to, alter };
	if (pthread_create(&th, 0, toucher, t)) die("pthread_create");
}

static pid_t spawn(void) { pid_t p = fork(); if (p < 0) die("fork"); return p; }

/* ---- scenarios ---------------------------------------------------------- */

/*
 * C: target and handler are different processes; the descriptor crosses over a
 * Unix socket. With close_own the target then drops its copy, so nothing in its
 * own descriptor table shows that someone else decides its page faults.
 * The handler serves `served` pages, reads one more fault, and withholds it.
 */
static void separate(const char *sc, const char *tn, const char *hn, int close_own, int served)
{
	int s[2];
	if (socketpair(AF_UNIX, SOCK_STREAM, 0, s)) die("socketpair");
	if (!spawn()) {
		name(hn);
		close(s[1]);
		int fd = recv_fd(s[0]);
		close(s[0]);
		for (int i = 0; i < served; i++) serve(fd, next_fault(fd));
		/* read, never answered; the address is what the kernel handed us */
		say("{\"kind\":\"withheld\",\"scenario\":\"%s\",\"reader_pid\":%d,\"address\":%lu}",
		    sc, getpid(), (unsigned long)next_fault(fd));
		say("{\"kind\":\"waiter\",\"scenario\":\"%s\",\"pid\":%d,\"via\":\"read\"}", sc, getpid());
		next_fault(fd);			/* blocks: the waiting reader */
		forever();
	}
	if (!spawn()) {
		name(tn);
		close(s[0]);
		char *p = region(16);
		int fd = uffd_new(0, 0);
		reg(sc, fd, p, 16 * PG, UFFDIO_REGISTER_MODE_MISSING);
		send_fd(s[1], fd);
		close(s[1]);
		if (close_own) close(fd);
		touch(p, 0, 15, 0);
		forever();
	}
	close(s[0]);
	close(s[1]);
}

/* B: one process, handler thread waits in poll(). */
static void *poll_loop(void *arg)
{
	int fd = (int)(intptr_t)arg;
	name("self-poller");
	say("{\"kind\":\"waiter\",\"scenario\":\"B\",\"pid\":%d,\"via\":\"poll\"}", getpid());
	for (;;) {
		struct pollfd p = { fd, POLLIN, 0 };
		if (poll(&p, 1, -1) < 0) die("poll");
		drain(fd, 1);
	}
}

static void same_process(void)
{
	if (spawn()) return;
	name("self-handled");
	char *p = region(8);
	int fd = uffd_new(0, O_NONBLOCK);
	reg("B", fd, p, 8 * PG, UFFDIO_REGISTER_MODE_MISSING);
	pthread_t th;
	if (pthread_create(&th, 0, poll_loop, (void *)(intptr_t)fd)) die("pthread_create");
	touch(p, 0, 3, 0);
	forever();
}

/* D: three ranges with three modes on one context, made by /dev/userfaultfd.
 * One fault is raised and nobody reads it. */
static void many_ranges(void)
{
	if (spawn()) return;
	name("three-modes");
	int fd = uffd_new_dev(UFFD_FEATURE_MINOR_SHMEM | UFFD_FEATURE_PAGEFAULT_FLAG_WP);
	char *a = region(4), *b = region(8);
	int m = memfd_create("minor", MFD_CLOEXEC);
	if (m < 0 || ftruncate(m, 6 * PG)) die("memfd");
	char *c = mmap(0, 6 * PG, PROT_READ | PROT_WRITE, MAP_SHARED, m, 0);
	if (c == MAP_FAILED) die("mmap shmem");
	reg("D", fd, a, 4 * PG, UFFDIO_REGISTER_MODE_MISSING);
	reg("D", fd, b, 8 * PG, UFFDIO_REGISTER_MODE_MISSING | UFFDIO_REGISTER_MODE_WP);
	reg("D", fd, c, 6 * PG, UFFDIO_REGISTER_MODE_MINOR);
	say("{\"kind\":\"unread\",\"scenario\":\"D\",\"target_pid\":%d,\"address\":%lu}",
	    getpid(), (unsigned long)a + 2 * PG);
	touch(a, 2, 2, 0);
	forever();
}

/* E: creator closed its descriptor, two other processes still hold it. */
static void two_holders(void)
{
	int s[2];
	if (socketpair(AF_UNIX, SOCK_STREAM, 0, s)) die("socketpair");
	if (!spawn()) {
		name("holder-one");
		close(s[1]);
		int fd = recv_fd(s[0]);
		close(s[0]);
		if (!spawn()) { name("holder-two"); (void)dup(fd); forever(); }
		forever();
	}
	if (!spawn()) {
		name("fd-closed");
		close(s[0]);
		char *p = region(5);
		int fd = uffd_new(0, 0);
		reg("E", fd, p, 5 * PG, UFFDIO_REGISTER_MODE_MISSING);
		send_fd(s[1], fd);
		close(s[1]);
		close(fd);
		forever();
	}
	close(s[0]);
	close(s[1]);
}

/* F: ordinary post-copy restore, as in VM live migration. Every page is served
 * and the pager waits on epoll. */
static void benign(void)
{
	int s[2];
	if (socketpair(AF_UNIX, SOCK_STREAM, 0, s)) die("socketpair");
	if (!spawn()) {
		name("restore-pager");
		close(s[1]);
		int fd = recv_fd(s[0]), ep = epoll_create1(EPOLL_CLOEXEC);
		close(s[0]);
		struct epoll_event e = { .events = EPOLLIN };
		if (ep < 0 || epoll_ctl(ep, EPOLL_CTL_ADD, fd, &e)) die("epoll");
		say("{\"kind\":\"waiter\",\"scenario\":\"F\",\"pid\":%d,\"via\":\"epoll\"}", getpid());
		for (;;) if (epoll_wait(ep, &e, 1, -1) == 1) drain(fd, 0);
	}
	if (!spawn()) {
		name("restored-guest");
		close(s[0]);
		char *p = region(12);
		int fd = uffd_new(0, O_NONBLOCK);
		reg("F", fd, p, 12 * PG, UFFDIO_REGISTER_MODE_MISSING);
		send_fd(s[1], fd);
		close(s[1]);
		touch(p, 0, 11, 1);
		forever();
	}
	close(s[0]);
	close(s[1]);
}

/* H: the only reference left is inside an unread Unix-socket message, so no
 * descriptor table in the system contains it. */
static void in_flight(void)
{
	if (spawn()) return;
	name("in-flight");
	int s[2];
	if (socketpair(AF_UNIX, SOCK_STREAM, 0, s)) die("socketpair");
	char *p = region(7);
	int fd = uffd_new(0, 0);
	reg("H", fd, p, 7 * PG, UFFDIO_REGISTER_MODE_MISSING);
	send_fd(s[1], fd);
	close(fd);
	say("{\"kind\":\"inflight\",\"scenario\":\"H\",\"receiver_pid\":%d,\"receiver_fd\":%d}",
	    getpid(), s[0]);
	forever();
}

/* A: ordinary processes and the other anonymous-inode descriptor types. */
static void ordinary(void)
{
	for (int i = 0; i < 4; i++) {
		if (spawn()) continue;
		char n[16];
		snprintf(n, sizeof n, "ordinary-%d", i);
		name(n);
		char *p = region(16);
		memset(p, i, 16 * PG);
		int ep = epoll_create1(0), ev = eventfd(0, 0);
		int tf = timerfd_create(CLOCK_MONOTONIC, 0);
		struct epoll_event e = { .events = EPOLLIN };
		if (ep < 0 || ev < 0 || tf < 0 || epoll_ctl(ep, EPOLL_CTL_ADD, ev, &e)) die("anon fds");
		epoll_wait(ep, &e, 1, -1);
		forever();
	}
}

/* ---- ground truth from the running kernel ------------------------------- */

struct ref { int pid, fd, group; };

static int slurp(const char *path, char *b, int n)
{
	int fd = open(path, O_RDONLY), r;
	if (fd < 0) return -1;
	r = read(fd, b, n - 1);
	close(fd);
	if (r < 0) r = 0;
	b[r] = 0;
	while (r && b[r - 1] == '\n') b[--r] = 0;
	return r;
}

static int number(const char *s) { return *s >= '0' && *s <= '9' ? atoi(s) : 0; }

static void kernel_truth(void)
{
	struct ref refs[64];
	int nrefs = 0, groups = 0;
	char path[128], b[256], comm[32];
	DIR *proc = opendir("/proc"), *d;
	struct dirent *e, *f;
	while ((e = readdir(proc))) {
		int pid = number(e->d_name);
		if (!pid) continue;
		/* descriptors; kcmp says which ones are the same open file */
		snprintf(path, sizeof path, "/proc/%d/fd", pid);
		if ((d = opendir(path))) {
			while ((f = readdir(d))) {
				snprintf(path, sizeof path, "/proc/%d/fd/%s", pid, f->d_name);
				int n = readlink(path, b, sizeof b - 1);
				if (n <= 0) continue;
				b[n] = 0;
				if (strcmp(b, "anon_inode:[userfaultfd]") || nrefs == 64) continue;
				struct ref r = { pid, atoi(f->d_name), -1 };
				for (int i = 0; i < nrefs && r.group < 0; i++)
					if (!syscall(SYS_kcmp, refs[i].pid, pid, KCMP_FILE, refs[i].fd, r.fd))
						r.group = refs[i].group;
				if (r.group < 0) r.group = groups++;
				refs[nrefs++] = r;
				snprintf(path, sizeof path, "/proc/%d/comm", pid);
				slurp(path, comm, sizeof comm);
				snprintf(path, sizeof path, "/proc/%d/fdinfo/%d", pid, r.fd);
				slurp(path, b, sizeof b);
				char *pe = strstr(b, "pending:"), *to = strstr(b, "total:");
				say("{\"kind\":\"holder\",\"pid\":%d,\"comm\":\"%s\",\"fd\":%d,\"same_file_group\":%d,"
				    "\"pending\":%d,\"total\":%d}", pid, comm, r.fd, r.group,
				    pe ? atoi(pe + 8) : -1, to ? atoi(to + 6) : -1);
			}
			closedir(d);
		}
		/* registered mappings, from the kernel's own VmFlags */
		snprintf(path, sizeof path, "/proc/%d/smaps", pid);
		FILE *sm = fopen(path, "r");
		if (sm) {
			unsigned long lo = 0, hi = 0, x, y, rss = 0;
			while (fgets(b, sizeof b, sm)) {
				if (sscanf(b, "%lx-%lx ", &x, &y) == 2) { lo = x; hi = y; }
				sscanf(b, "Rss: %lu kB", &rss);
				if (strncmp(b, "VmFlags:", 8)) continue;
				int um = !!strstr(b, " um"), uw = !!strstr(b, " uw"), ui = !!strstr(b, " ui");
				if (um | uw | ui)
					say("{\"kind\":\"range\",\"pid\":%d,\"start\":%lu,\"end\":%lu,\"missing\":%d,"
					    "\"wp\":%d,\"minor\":%d,\"resident_pages\":%lu}", pid, lo, hi, um, uw, ui, rss / 4);
			}
			fclose(sm);
		}
		/* threads the kernel says are asleep inside userfaultfd code */
		snprintf(path, sizeof path, "/proc/%d/task", pid);
		if ((d = opendir(path))) {
			while ((f = readdir(d))) {
				int tid = number(f->d_name);
				if (!tid) continue;
				snprintf(path, sizeof path, "/proc/%d/task/%d/wchan", pid, tid);
				if (slurp(path, b, sizeof b) <= 0) continue;
				if (strcmp(b, "handle_userfault") && !strstr(b, "userfaultfd")) continue;
				snprintf(path, sizeof path, "/proc/%d/task/%d/comm", pid, tid);
				slurp(path, comm, sizeof comm);
				say("{\"kind\":\"sleeping\",\"pid\":%d,\"tid\":%d,\"comm\":\"%s\",\"wchan\":\"%s\"}",
				    pid, tid, comm, b);
			}
			closedir(d);
		}
	}
	closedir(proc);
}

int main(void)
{
	char cmd[512];
	mkdir("/proc", 0755);
	mkdir("/dev", 0755);
	mount("proc", "/proc", "proc", 0, 0);
	mount("dev", "/dev", "devtmpfs", 0, 0);
	int tty = open("/dev/ttyS0", O_RDWR);
	if (tty >= 0) { dup2(tty, 0); dup2(tty, 1); dup2(tty, 2); if (tty > 2) close(tty); }
	slurp("/proc/cmdline", cmd, sizeof cmd);
	ordinary();
	if (strstr(cmd, "fl.set=headline")) {
		separate("C", "victim-app", "remote-pager", 1, 3);
	} else if (strstr(cmd, "fl.set=matrix")) {
		same_process();
		separate("C", "shared-target", "shared-pager", 0, 2);
		many_ranges();
		two_holders();
		benign();
		in_flight();
	}
	sleep(3);
	slurp("/proc/version", cmd, sizeof cmd);
	say("{\"kind\":\"kernel\",\"version\":\"%s\"}", cmd);
	kernel_truth();
	say("{\"kind\":\"ready\"}");
	forever();
}
