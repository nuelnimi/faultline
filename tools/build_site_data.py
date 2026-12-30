#!/usr/bin/env python3
"""Write site/data.js: the real results, a map of the real RAM image, the bytes of
the supplied pages, and the plugin's answers to three kinds of damage.

The map is one hex digit per 4 KiB page of samples/headline.raw: 0 for an empty
page, up to f for a page with no zero bytes.
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))
from flimage import FaultLine, Image  # noqa: E402

raw = (ROOT / "samples/headline.raw").read_bytes()
digits = []
for i in range(0, len(raw), 4096):
    used = 4096 - raw.count(0, i, i + 4096)
    digits.append("0" if not used else f"{max(1, min(15, used * 16 // 4096)):x}")
graph = json.loads((ROOT / "expected/headline.json").read_text())
image = Image(ROOT / "samples/headline.raw")
# Every physical page holding a field that FaultLine cites for the headline case.
steps = [s for c in graph["contexts"] for g in ("ranges", "holders", "waiters", "faults")
         for e in c[g] for s in e["evidence"]]  # fmt: skip
pages = sorted({image.physical(int(s["at"], 16)) >> 12 for s in steps})

# The start of each supplied page, read from both processes' memory.
bytes_of = {}
for c in graph["contexts"]:
    for r in c["ranges"]:
        for p in r["supplied"]:
            copy = p["copies"][0]
            frame = int(copy["frame"], 16)
            bytes_of[p["address"]] = raw[frame:frame + 160].hex()


def field(group, name):
    return next(int(s["at"], 16) for c in graph["contexts"] for e in c[group]
                for s in e["evidence"] if name in s["field"])  # fmt: skip


walker = FaultLine._walk(image.context, image.module, False)
innocent = next(t for t in walker.tasks.values() if t["comm"] == "ordinary-1")
damage = []


def record(title, detail, verdict):
    g = image.graph(True)
    damage.append({"title": title, "detail": detail, "verdict": verdict,
                   "summaries": [c["summary"] for c in g["contexts"]],
                   "unknowns": [u["what"] + ": " + u["why"] for u in g["unknowns"]],
                   "complete": all(c["accounting"]["complete"] for c in g["contexts"])})  # fmt: skip
    image.repair()


image.overwrite(field("holders", "private_data"), bytes(8))
record("Erase a pointer", "The descriptor no longer leads to its userfaultfd",
       "It stops naming a handler, and says why.")
image.overwrite(field("waiters", "wait_queue_entry.private"), int(innocent["task"], 16).to_bytes(8, "little"))
record("Frame an innocent process", f"The waiting entry now names {innocent['comm']} ({innocent['pid']})",
       f"It refuses to blame {innocent['comm']}.")
# That verdict is only true if the bystander appears nowhere as a participant.
assert innocent["comm"] not in " ".join(damage[-1]["summaries"])
image.lose_page(field("ranges", "userfaultfd_ctx.mm"))
record("Lose a page of memory", "The page holding the userfaultfd itself is gone",
       "It claims nothing, and lists what is missing.")
assert "no holder was found" in damage[0]["summaries"][0] and not damage[2]["summaries"]
data = {
    "cases": {n: json.loads((ROOT / f"expected/{n}.json").read_text())
              for n in ("headline", "matrix", "matrix-6.1", "negative")},
    "ram": "".join(digits),
    "evidence_pages": pages,
    "bytes": bytes_of,
    "damage": damage,
}  # fmt: skip
(ROOT / "site/data.js").write_text("window.FAULTLINE = " + json.dumps(data, separators=(",", ":")) + ";\n")
print(len(digits), "pages;", sum(d != "0" for d in digits), "in use; evidence in", pages)
