#!/usr/bin/env python3
"""Attack page tracing and check that it never points at the wrong process.

For every page that was traced to a holder:
  altered   change one byte of the holder's copy     -> must no longer match
  missing   drop the holder's copy from the image    -> must no longer match
  planted   put the same bytes in a bystander's page -> must be called ambiguous

  tests/page_tracing.py IMAGE
"""
import sys

from flimage import FaultLine, Image


def traced(graph):
    return {
        (c["address"], p["address"]): p
        for c in graph["contexts"] for r in c["ranges"] for p in r["supplied"] if p["copies"]
    }  # fmt: skip


def main(path):
    image = Image(path)
    walker = FaultLine._walk(image.context, image.module, True)
    clean = traced(FaultLine._describe(walker))
    assert clean and all(p["origin"] == "holder" for p in clean.values())
    involved = {c["pid"] for p in clean.values() for c in p["copies"]}
    task, users = next((t, u) for t, u in walker.spaces if u[0]["comm"].startswith("ordinary"))
    assert users[0]["pid"] not in involved
    seen = {f for p in clean.values() for f in (c["frame"] for c in p["copies"])}
    decoy = next(f for _, _, f in walker._user_pages(task) if f"{f:#x}" not in seen)
    bad = 0
    for key, page in clean.items():
        frame = int(page["copies"][0]["frame"], 16)
        data = image.base.read(frame, 4096)
        for kind in ("altered", "missing", "planted"):
            if kind == "altered":
                image.patches[frame + 2000] = bytes([data[2000] ^ 1])
            elif kind == "missing":
                image.holes.add(frame >> 12)
            else:
                image.patches[decoy] = data
            now = traced(image.graph(True)).get(key)
            if kind == "planted":
                ok = now and now["origin"] == "ambiguous" and users[0]["pid"] in {c["pid"] for c in now["copies"]}
            else:
                ok = now is None
            if not ok:
                bad += 1
                print("WRONG", kind, page["address"], now)
            image.repair()
    print(f"{path}: {len(clean)} traced pages, {3 * len(clean)} attacks, {bad} wrong")
    return bad


if __name__ == "__main__":
    sys.exit(1 if main(sys.argv[1]) else 0)
