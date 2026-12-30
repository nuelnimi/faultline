#!/bin/sh
# One command: set up Volatility if needed, verify the sample, run FaultLine,
# and check the result.    ./demo.sh          the headline case
#                          ./demo.sh --all    all four images, two kernels
set -eu
cd "$(dirname "$0")"
VOLATILITY=2.28.2
if [ -x .venv/bin/python ]; then PY=.venv/bin/python; else
    for c in python3.13 python3.12 python3.11 python3.10 python3; do
        if command -v $c >/dev/null 2>&1 && $c -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then PY=$c; break; fi
    done
    [ -n "${PY:-}" ] || { echo "FAIL  Python 3.10 or newer is required" >&2; exit 2; }
    echo "Setting up Volatility $VOLATILITY in .venv (first run only) ..."
    $PY -m venv .venv
    PY=.venv/bin/python
fi
$PY -c "import volatility3" 2>/dev/null || $PY -m pip -q install --disable-pip-version-check "volatility3==$VOLATILITY"
exec $PY demo.py "$@"
