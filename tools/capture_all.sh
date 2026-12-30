#!/bin/sh
# Rebuild the fixture and recapture every published sample, in parallel.
#   tools/capture_all.sh VMLINUZ_6_12 VMLINUZ_6_1
set -eu
cd "$(dirname "$0")/.."
PY=${PYTHON:-.venv/bin/python}
sh tools/build_fixture.sh
"$PY" tools/capture.py --kernel "$1" --set headline --out samples/headline & a=$!
"$PY" tools/capture.py --kernel "$1" --set none     --out samples/negative & b=$!
"$PY" tools/capture.py --kernel "$1" --set matrix   --out samples/matrix & c=$!
"$PY" tools/capture.py --kernel "$2" --set matrix   --out samples/matrix-6.1 & d=$!
wait $a && wait $b && wait $c && wait $d
