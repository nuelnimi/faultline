#!/usr/bin/env python3
"""Verify the samples, run FaultLine on them, and check every result.

Exits 0 only if each image and symbol table is present, matches its published
SHA-256, yields exactly the expected graph, and agrees with the ground truth
recorded inside the live VM. Exit 2 means a missing or wrong prerequisite,
exit 1 a wrong result.
"""
import argparse
import concurrent.futures
import hashlib
import json
import lzma
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "tests"))
from compare import compare  # noqa: E402

SAMPLES = {
    "headline": "one process answers another's page faults, and the target shows no trace",
    "negative": "ordinary processes, no userfaultfd",
    "matrix": "six situations at once, Linux 6.12",
    "matrix-6.1": "the same six on Linux 6.1, where the structures are laid out differently",
}
SYMBOLS = {
    "headline": "debian-6.12.117+deb13-cloud-amd64", "negative": "debian-6.12.117+deb13-cloud-amd64",
    "matrix": "debian-6.12.117+deb13-cloud-amd64", "matrix-6.1": "debian-6.1.0-50-cloud-amd64",
}  # fmt: skip
VOLATILITY = "2.28.2"


class Prerequisite(Exception):
    pass


def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def prepare(name, sums):
    """Return a verified raw image, unpacking it on first use."""
    raw, packed = ROOT / "samples" / f"{name}.raw", ROOT / "samples" / f"{name}.raw.xz"
    symbols = ROOT / "symbols" / "linux" / f"{SYMBOLS[name]}.json.xz"
    if not symbols.exists():
        raise Prerequisite(f"symbol table missing: {symbols.relative_to(ROOT)}")
    if not raw.exists():
        if not packed.exists():
            raise Prerequisite(f"memory image missing: samples/{packed.name}")
        if digest(packed) != sums[packed.name]:
            raise Prerequisite(f"samples/{packed.name} does not match its published SHA-256")
        partial = raw.with_suffix(".partial")
        with lzma.open(packed) as src, open(partial, "wb") as dst:
            shutil.copyfileobj(src, dst, 1 << 20)
        partial.rename(raw)
    if digest(raw) != sums[raw.name]:
        raise Prerequisite(f"samples/{raw.name} does not match its published SHA-256; delete it and retry")
    return raw


def analyse(name, sums):
    raw = prepare(name, sums)
    with tempfile.TemporaryDirectory() as out:
        beside = pathlib.Path(sys.executable).with_name("vol")
        vol = str(beside) if beside.exists() else shutil.which("vol")
        if not vol:
            raise Prerequisite("the 'vol' command was not found; run ./demo.sh")
        cmd = [vol, "-q",
               "-p", str(ROOT / "plugins"), "-s", str(ROOT / "symbols"), "-o", out,
               "-f", str(raw), "-r", "pretty", "linux.faultline.FaultLine", "--graph", "--pages"]  # fmt: skip
        began = time.time()
        run = subprocess.run(cmd, capture_output=True, text=True)
        seconds = time.time() - began
        result = pathlib.Path(out) / "faultline.json"
        if run.returncode or not result.exists():
            detail = (run.stderr or run.stdout).strip()
            if "nsatisfied" in detail:
                detail = "Volatility found no symbol table matching this kernel.\n" + detail
            raise Prerequisite(f"Volatility did not complete on {name}:\n{detail[-1500:]}")
        graph = json.loads(result.read_text())
    truth = json.loads((ROOT / "samples" / f"{name}.truth.json").read_text())
    expected = json.loads((ROOT / "expected" / f"{name}.json").read_text())
    return dict(name=name, seconds=seconds, graph=graph, same=graph == expected, facts=compare(truth, graph))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--all", action="store_true", help="all four images instead of the headline case")
    names = list(SAMPLES) if ap.parse_args().all else ["headline"]
    try:
        from volatility3.framework import constants
    except ImportError:
        raise Prerequisite(f"Volatility is not installed. Run ./demo.sh, or pip install volatility3=={VOLATILITY}")
    if constants.PACKAGE_VERSION != VOLATILITY:
        print(f"note: tested with Volatility {VOLATILITY}, running {constants.PACKAGE_VERSION}")
    sums = dict(reversed(line.split()) for line in (ROOT / "samples" / "SHA256SUMS").read_text().splitlines())

    failed = False
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for r in pool.map(lambda n: analyse(n, sums), names):
            print(f"\n{r['name']}: {SAMPLES[r['name']]}")
            print(f"  Linux {r['graph']['kernel_release']}, image verified, {r['seconds']:.1f} s")
            for c in r["graph"]["contexts"]:
                a = c["accounting"]
                print(f"  - {c['summary']}")
                print(f"    every reference explained: {'yes' if a['complete'] else 'NO'} "
                      f"(file {a['file_refs_found']}/{a['file_refs_kernel']}, "
                      f"context {a['context_refs_found']}/{a['context_refs_kernel']})")  # fmt: skip
            if not r["graph"]["contexts"]:
                print("  - no userfaultfd in use")
            facts = sum(n for _, n, _, _ in r["facts"])
            missed = sum(len(m) for _, _, m, _ in r["facts"])
            false = sum(len(f) for _, _, _, f in r["facts"])
            ok = r["same"] and not missed and not false
            failed |= not ok
            print(f"  {'PASS' if ok else 'FAIL'}  {facts} facts checked against the live kernel: "
                  f"{missed} missed, {false} false; graph {'matches' if r['same'] else 'DIFFERS FROM'} "
                  f"expected/{r['name']}.json")  # fmt: skip
    if names == ["headline"]:
        print("\nFull table:\n  .venv/bin/vol -p plugins -s symbols -f samples/headline.raw -r pretty "
              "linux.faultline.FaultLine")  # fmt: skip
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Prerequisite as e:
        print(f"FAIL  {e}", file=sys.stderr)
        sys.exit(2)
