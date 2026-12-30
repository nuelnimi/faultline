#!/usr/bin/env python3
"""Damage every pointer FaultLine relies on and check that it stays honest.

For each field cited as evidence in the undamaged result, simulate four kinds of
damage: zeroed, random value, redirected to a different live kernel object, and
the whole page missing from the image. After each, the plugin must not
  crash    raise instead of returning a result
  invent   state a relationship that is not in the undamaged result
  hide     lose a relationship without saying that something is unknown or
           unaccounted for

  tests/fault_injection.py IMAGE [--kind zero|random|redirect|missing] [--json F]
"""
import argparse
import json
import random
import struct
import sys

from flimage import Image, edges

KINDS = ("zero", "random", "redirect", "missing")


def evidence(graph):
    fields = {}
    for c in graph["contexts"]:
        for group in ("ranges", "holders", "in_flight", "waiters", "faults"):
            for edge in c[group]:
                for step in edge["evidence"]:
                    fields[step["at"]] = step
    return [fields[k] for k in sorted(fields)]


def admits(graph):
    """Does this result tell the reader that it is not the whole story?"""
    return bool(graph["unknowns"]) or any(
        not c["accounting"]["complete"] for c in graph["contexts"]
    )


def run(path, kinds):
    image = Image(path)
    clean = image.graph()
    truth, steps = edges(clean), evidence(clean)
    assert truth and not admits(clean), "the undamaged image must give a complete result"
    rng = random.Random(2026)
    targets = sorted({s["value"] for s in steps if int(s["value"], 16) >> 47})
    tally = {k: dict(runs=0, unaffected=0, reported=0, crash=0, invent=0, hide=0) for k in kinds}
    problems = []
    for kind in kinds:
        for step in steps:
            at = int(step["at"], 16)
            if kind == "missing":
                image.lose_page(at)
            else:
                value = {
                    "zero": 0,
                    "random": rng.getrandbits(64),
                    "redirect": int(rng.choice([t for t in targets if t != step["value"]]), 16),
                }[kind]
                image.overwrite(at, struct.pack("<Q", value))
            t = tally[kind]
            t["runs"] += 1
            try:
                graph = image.graph()
                now = edges(graph)
                if now - truth:
                    outcome = "invent"
                elif truth - now:
                    outcome = "reported" if admits(graph) else "hide"
                else:
                    outcome = "reported" if admits(graph) else "unaffected"
                detail = sorted(map(str, now - truth or truth - now))[:3]
            except Exception as e:  # any escape is a failure
                outcome, detail = "crash", [f"{type(e).__name__}: {e}"]
            t[outcome] += 1
            if outcome in ("crash", "invent", "hide"):
                problems.append(dict(kind=kind, field=step["field"], at=step["at"], outcome=outcome, detail=detail))
            image.repair()
    assert edges(image.graph()) == truth, "damage must not persist between runs"
    return dict(fields=len(steps), tally=tally, problems=problems)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("--kind", choices=KINDS, action="append")
    ap.add_argument("--json")
    a = ap.parse_args()
    result = run(a.image, a.kind or KINDS)
    if a.json:
        json.dump(result, open(a.json, "w"), indent=1)
    for kind, t in result["tally"].items():
        print(kind, t)
    for p in result["problems"]:
        print("  ", p["outcome"], p["kind"], p["field"], p["detail"])
    sys.exit(1 if result["problems"] else 0)
