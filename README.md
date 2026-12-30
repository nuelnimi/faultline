# FaultLine

A Volatility 3 plugin that finds which Linux process can supply another process's memory, from one memory image.

Linux `userfaultfd` lets a process hand over the resolution of its own page faults to whoever holds a file descriptor. The descriptor can be passed to a second process and closed by the first. From then on the second process decides what the first one reads from that memory, and the first one's open files and mappings look ordinary.

FaultLine recovers the relationship from the kernel's own pointers and shows every pointer it used.

## Try it

```sh
./demo.sh          # the headline case
./demo.sh --all    # four images, two kernels
```

This needs Python 3.10 or newer. The first run installs Volatility 2.28.2 into `.venv`. The script checks the SHA-256 of each image, runs the plugin, and compares the result with `expected/` and with ground truth recorded inside the live machine. It exits 0 on success, 1 on a wrong result, and 2 if something it needs is missing or altered.

```
headline: one process answers another's page faults, and the target shows no trace
  Linux 6.12.117+deb13-cloud-amd64, image verified
  - Page faults of victim-app (131) can be answered only from outside, by remote-pager (130); 1 thread frozen on a fault
    every reference explained: yes (file 1/1, context 2/2)
  PASS  8 facts checked against the live kernel: 0 missed, 0 false; graph matches expected/headline.json
```

To see it as a picture, open `site/index.html` in a browser. It works offline and holds the same results.

## Use it on your own image

```sh
vol -p plugins -s symbols -f memory.raw linux.faultline.FaultLine
```

| Option | Effect |
|---|---|
| `--pid 131 130` | Only situations in which one of these processes takes part |
| `--graph` | Also write the full evidence graph to `faultline.json` (in the `-o` directory) |

Open the resulting `faultline.json` in `site/index.html` to explore it. The file is read in the browser and not uploaded.

You need an x86-64 image and a matching symbol table with static symbols, as [dwarf2json](https://github.com/volatilityfoundation/dwarf2json) makes from a debug kernel. If the symbols have no userfaultfd support the plugin stops and says so.

## Read the output

Each `context` row is one userfaultfd, followed by what is attached to it.

| Role | Meaning |
|---|---|
| `target` | The process whose memory is registered |
| `range` | A registered range, its mode (`missing`, `wp`, `minor`) and how many pages are present |
| `holder` | A process with the descriptor open. "Potential handler" unless one of its threads is asleep waiting for faults |
| `in-flight` | The descriptor is inside a Unix-socket message nobody has received |
| `waiter` | A thread asleep in `read()`, `poll()` or `epoll_wait()` until a fault arrives |
| `fault` | A thread frozen on a fault, the address, and whether anyone has read the fault |
| `check` | References found, against the number the kernel counts |
| `unknown` | Something that could not be read or that contradicts itself |

The Mode column of a `context` row says who can answer: `cross-process`, `shared`, `same-process`, `in-flight`, `no-visible-holder` or `contradictory`.

`complete` in the `check` row means that every reference the kernel counts is accounted for, so no holder is missing. `incomplete` means that something else holds a reference.

## What it does not claim

- **That anything is malicious.** Live migration, sandboxes and garbage collectors use userfaultfd.
- **Who created or sent a descriptor.** An image shows who holds it at capture.
- **Who answered earlier faults.** The kernel does not record that. FaultLine reports who holds the descriptor and who is waiting.

## Contents

| Path | |
|---|---|
| `plugins/linux/faultline.py` | The plugin |
| `samples/` | Four memory images, their ground truth and SHA-256 sums |
| `symbols/linux/` | Symbol tables for the two kernels |
| `expected/` | The exact graph for each image |
| `fixtures/`, `tools/` | Source of the test programs, and the capture scripts |
| `tests/` | Ground-truth comparison and fault injection |
| `site/` | The explainer and explorer |
| `WRITEUP.md` | Motivation, method and validation |

The plugin is under the [Volatility Software License 1.0](LICENSE). The fixture in `fixtures/` is MIT.
