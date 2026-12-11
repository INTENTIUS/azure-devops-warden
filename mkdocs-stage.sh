#!/usr/bin/env bash
# Stage the curated docs (which live at the repo root for GitHub) into docs/ for MkDocs.
# Each page is copied over its staged copy; nothing is deleted. A page dropped from
# this list stays in docs/ (which git ignores) until someone clears it by hand.
set -euo pipefail
cd "$(dirname "$0")"

mkdir -p docs
cp README.md SETUP.md POLICY.md CLI.md CYCLES.md CI.md docs/

echo ">> staged docs/ for mkdocs"
