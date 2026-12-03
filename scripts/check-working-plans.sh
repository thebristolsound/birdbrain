#!/usr/bin/env bash
set -euo pipefail

paths=$(git ls-tree -r --full-tree --name-only HEAD -- docs/plans)
if [ -n "$paths" ]; then
  printf 'Track working plans in GitHub issues. Remove these paths from the commit:\n%s\n' "$paths" >&2
  exit 1
fi
