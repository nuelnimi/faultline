#!/bin/sh
# Cross-compiles the fixture (static x86-64) and packs it as an initramfs.
# Needs only `pip install ziglang`. Output: .work/initramfs.gz
set -eu
cd "$(dirname "$0")/.."
PY=${PYTHON:-.venv/bin/python}
mkdir -p .work/root
"$PY" -m ziglang cc -target x86_64-linux-musl -static -O1 -s -Wall -Wextra \
    -o .work/root/init fixtures/uffd_fixture.c
(cd .work/root && printf 'init\n' | cpio -o -H newc 2>/dev/null | gzip -9n > ../initramfs.gz)
ls -l .work/initramfs.gz
