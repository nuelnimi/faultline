#!/bin/sh
# Build dist/faultline.tar.gz (everything) and dist/faultline-email.tar.gz
# (headline sample only and no site, small enough to attach).
set -eu
cd "$(dirname "$0")/.."
rm -rf dist && mkdir -p dist/faultline
export COPYFILE_DISABLE=1
FILES="README.md WRITEUP.md LICENSE demo.sh demo.py .gitignore plugins symbols expected fixtures tools tests site samples"
tar -cf - --exclude '*.raw' --exclude '*.partial' --exclude __pycache__ --exclude .DS_Store $FILES | tar -xf - -C dist/faultline
tar -czf dist/faultline.tar.gz -C dist faultline
tar -czf dist/faultline-email.tar.gz --exclude faultline/site --exclude 'faultline/samples/matrix*' \
    --exclude 'faultline/samples/negative*' --exclude '*6.1.0-50*' -C dist faultline
rm -rf dist/faultline
ls -l dist
