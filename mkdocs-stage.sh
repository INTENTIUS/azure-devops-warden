#!/usr/bin/env bash
# Stage the curated docs (which live at the repo root for GitHub) into docs/ for MkDocs.
set -euo pipefail
cd "$(dirname "$0")"

rm -rf docs
mkdir -p docs

cp README.md docs/
cp SETUP.md docs/
cp POLICY.md docs/
cp CLI.md docs/
cp CYCLES.md docs/

echo ">> staged docs/ for mkdocs"
