# FaultLine

A Volatility 3 plugin that finds which Linux process can supply another process's memory, from one memory image.

**Watch the 3-minute demo: https://youtu.be/ZOtKG8okHXA**

**See it in action: https://faultline.feranmioladele04.workers.dev**

Linux `userfaultfd` lets a process hand over the resolution of its own page faults to whoever holds a file descriptor. The descriptor can be passed to a second process and closed by the first. From then on the second process decides what the first one reads from that memory, and the first one's open files and mappings look ordinary.

FaultLine recovers the relationship from the kernel's own pointers and shows every pointer it used. With `--pages` it also finds where the supplied data still sits in the memory of the process that supplied it.

## Who it is for

**People who investigate compromised Linux machines.** When a server behaves strangely, a responder saves its memory and runs Volatility on the image. FaultLine is the plugin to run when the question is "can another process control what this one reads?"

1. **Capture.** Take a memory image with the tool you already use.
2. **Run.** One command. The first line of the answer names both processes.
3. **Follow up.** Look at the process in control with the other plugins, use `--dump` to save the registered memory, and use the addresses in the output as evidence in the report.

**People who build forensic tools.** `--graph` writes the whole result as JSON, so a script can act on it:

```python
import json

for c in json.load(open("faultline.json"))["contexts"]:
    print(c["relation"], [t["comm"] for t in c["targets"]], [h["comm"] for h in c["holders"]])
# cross-process ['victim-app'] ['remote-pager']
```

It is not a live monitor and does not run on the machine under investigation.

## Try it

```sh
./demo.sh          # the headline case
./demo.sh --all    # four images, two kernels
```

This needs Python 3.10 or newer. The first run installs Volatility 2.28.2 into `.venv`. The script checks the SHA-256 of each image, runs the plugin, and compares the result with `expected/` and with ground truth recorded inside the live machine. It exits 0 on success, 1 on a wrong result, and 2 if something it needs is missing or altered.

```
headline: one process answers another's page faults, and the target shows no trace
  Linux 6.12.117+deb13-cloud-amd64, image verified
  - Page faults of victim-app (135) can be answered only from outside, by remote-pager (134); 1 thread frozen on a fault
    every reference explained: yes (file 1/1, context 2/2)
  PASS  11 facts checked against the live kernel: 0 missed, 0 false; graph matches expected/headline.json
```

To see it as a picture, visit the [live site](https://faultline.feranmioladele04.workers.dev) or open `site/index.html` in a browser. The local copy works offline, holds the same results, and shows the headline machine's real memory in 3D.

## Use it on your own image

```sh
vol -p plugins -s symbols -f memory.raw linux.faultline.FaultLine --pages
```

| Option | Effect |
|---|---|
| `--pid 135 134` | Only situations in which one of these processes takes part |
| `--pages` | Search every process for the contents of each supplied page |
| `--dump` | Save the contents of the registered ranges to files, for other tools |
| `--graph` | Also write the full evidence graph to `faultline.json` (in the `-o` directory) |

Open the resulting `faultline.json` in `site/index.html` to explore it. The file is read in the browser and not uploaded.

You need an x86-64 image and a matching symbol table with static symbols, as [dwarf2json](https://github.com/volatilityfoundation/dwarf2json) makes from a debug kernel. If the symbols have no userfaultfd support the plugin stops and says so.

## Read the output

Each `context` row is one userfaultfd, followed by what is attached to it.

| Role | Meaning |
|---|---|
| `target` | The process whose memory is registered |
| `range` | A registered range, its mode (`missing`, `wp`, `minor`) and how many pages are present |
| `page` | With `--pages`: a supplied page, and where else the same 4,096 bytes exist |
| `holder` | A process with the descriptor open. "Potential handler" unless one of its threads is asleep waiting for faults |
| `in-flight` | The descriptor is inside a Unix-socket message nobody has received |
| `waiter` | A thread asleep in `read()`, `poll()` or `epoll_wait()` until a fault arrives |
| `fault` | A thread frozen on a fault, the address, and whether anyone has read the fault |
| `check` | References found, against the number the kernel counts |
| `unknown` | Something that could not be read or that contradicts itself |

The Mode column of a `context` row says who can answer: `cross-process`, `shared`, `same-process`, `in-flight`, `no-visible-holder` or `contradictory`.

The Mode column of a `page` row says where its copies are: `holder` (only in a process that holds the descriptor), `ambiguous` (there and elsewhere), `elsewhere`, `no-copy` or `zero` (an empty page, which cannot be traced).

`complete` in the `check` row means that every reference the kernel counts is accounted for, so no holder is missing. `incomplete` means that something else holds a reference.

## What it does not claim

- **That anything is malicious.** Live migration, sandboxes and garbage collectors use userfaultfd.
- **Who created or sent a descriptor.** An image shows who holds it at capture.
- **Who copied a page.** The kernel does not record that. `--pages` shows that identical bytes are in a holder's memory and nowhere else, which is strong evidence of the source but not a record of the copy.

## Contents

| Path | |
|---|---|
| `plugins/linux/faultline.py` | The plugin |
| `samples/` | Four memory images, their ground truth and SHA-256 sums |
| `symbols/linux/` | Symbol tables for the two kernels |
| `expected/` | The exact graph for each image |
| `fixtures/`, `tools/` | Source of the test programs, and the capture scripts |
| `tests/` | Ground-truth comparison, fault injection and attacks on page tracing |
| `site/` | The explainer and explorer |
| `WRITEUP.md` | Motivation, method and validation |

The plugin is under the [Volatility Software License 1.0](LICENSE). The fixture in `fixtures/` is MIT. The libraries and fonts in `site/` keep their own licenses, listed in `site/LICENSES.txt`.
