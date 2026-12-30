#!/usr/bin/env python3
"""Compare a FaultLine graph with ground truth recorded inside the live VM.

  tests/compare.py samples/x.truth.json faultline.json

Truth comes from the running kernel (/proc/PID/{fd,fdinfo,smaps}, wchan, kcmp)
and from what each fixture asked for. FaultLine saw neither. Prints one line per
class of fact and exits 1 on any missed or false fact.
"""
import collections
import json
import sys

# Which process should hold a descriptor onto whose memory, by fixture design.
SCENARIOS = {
    "B": ("self-handled", {"self-handled"}, "same-process"),
    "D": ("three-modes", {"three-modes"}, "same-process"),
    "E": ("fd-closed", {"holder-one", "holder-two"}, "cross-process"),
    "F": ("restored-guest", {"restore-pager", "restored-guest"}, "shared"),
    "H": ("in-flight", set(), "in-flight"),
}
SCENARIO_C = {
    "headline": ("victim-app", {"remote-pager"}, "cross-process"),
    "matrix": ("shared-target", {"shared-pager", "shared-target"}, "shared"),
}


def modes(r):
    return "+".join(m for m in ("missing", "wp", "minor") if r[m])


def facts(truth, graph):
    by = collections.defaultdict(list)
    for r in truth["records"]:
        by[r["kind"]].append(r)
    ctxs = graph["contexts"]
    scenarios = dict(SCENARIOS)
    if truth["set"] in SCENARIO_C:
        scenarios["C"] = SCENARIO_C[truth["set"]]
    active = {r["scenario"] for r in by["intent"]}

    yield "registered ranges", {
        (r["pid"], r["start"], r["end"], modes(r), r["resident_pages"]) for r in by["range"]
    }, {
        (t["pid"], int(r["start"], 16), int(r["end"], 16), "+".join(r["modes"]), r["resident_pages"])
        for c in ctxs for t in c["targets"] for r in c["ranges"]
    }
    yield "descriptor holders", {(r["pid"], r["comm"], r["fd"]) for r in by["holder"]}, {
        (h["pid"], h["comm"], h["fd"]) for c in ctxs for h in c["holders"]
    }

    def partition(items):
        groups = collections.defaultdict(set)
        for key, member in items:
            groups[key].add(member)
        return {frozenset(g) for g in groups.values()}

    yield "same open file (kcmp)", partition(
        (r["same_file_group"], (r["pid"], r["fd"])) for r in by["holder"]
    ), partition((h["file"], (h["pid"], h["fd"])) for c in ctxs for h in c["holders"])
    yield "who holds whose memory", {
        (scenarios[s][0], frozenset(scenarios[s][1]), scenarios[s][2]) for s in active
    }, {
        (c["targets"][0]["comm"] if c["targets"] else None,
         frozenset(h["comm"] for h in c["holders"]), c["relation"]) for c in ctxs
    }
    yield "threads frozen on a fault", {
        (r["pid"], r["tid"]) for r in by["sleeping"] if r["wchan"] == "handle_userfault"
    }, {(f["thread"]["pid"], f["thread"]["tid"]) for c in ctxs for f in c["faults"]}
    yield "fault address and state", {(r["address"], "read") for r in by["withheld"]} | {
        (r["address"], "unread") for r in by["unread"]
    }, {(int(f["address"], 16), f["state"]) for c in ctxs for f in c["faults"]}
    yield "threads waiting for faults", {(r["pid"], r["via"]) for r in by["waiter"]}, {
        (w["thread"]["pid"], w["via"]) for c in ctxs for w in c["waiters"] if w["thread"]
    }
    yield "descriptors in transit", {(r["receiver_pid"], r["receiver_fd"]) for r in by["inflight"]}, {
        (r["pid"], r["fd"]) for c in ctxs for f in c["in_flight"] for r in f["receivers"]
    }
    yield "contexts fully accounted for", {(s,) for s in range(len(active))}, {
        (i,) for i, c in enumerate(ctxs) if c["accounting"]["complete"]
    }


def compare(truth, graph):
    return [(name, len(want), want - got, got - want) for name, want, got in facts(truth, graph)]


def main():
    truth, graph = (json.load(open(p)) for p in sys.argv[1:3])
    rows = compare(truth, graph)
    print(f"{'fact checked against the live kernel':38}{'expected':>9}{'missed':>8}{'false':>7}")
    for name, n, missed, false in rows:
        print(f"{name:38}{n:>9}{len(missed):>8}{len(false):>7}")
        for label, items in (("missed", missed), ("false", false)):
            for item in items:
                print(f"    {label}: {item}")
    bad = sum(len(m) + len(f) for _, _, m, f in rows)
    print(f"{'total':38}{sum(r[1] for r in rows):>9}{sum(len(r[2]) for r in rows):>8}"
          f"{sum(len(r[3]) for r in rows):>7}")
    if graph["unknowns"]:
        print(f"{len(graph['unknowns'])} unknown(s) reported by the plugin")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
