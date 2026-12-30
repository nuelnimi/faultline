#!/usr/bin/env python3
"""Write site/data.js: the real results, and a map of the real RAM image.

The map is one hex digit per 4 KiB page of samples/headline.raw: 0 for an empty
page, up to f for a page with no zero bytes.
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))
from flimage import Image  # noqa: E402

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
data = {
    "cases": {n: json.loads((ROOT / f"expected/{n}.json").read_text())
              for n in ("headline", "matrix", "matrix-6.1", "negative")},
    "ram": "".join(digits),
    "evidence_pages": pages,
}  # fmt: skip
(ROOT / "site/data.js").write_text("window.FAULTLINE = " + json.dumps(data, separators=(",", ":")) + ";\n")
print(len(digits), "pages;", sum(d != "0" for d in digits), "in use; evidence in", pages)
