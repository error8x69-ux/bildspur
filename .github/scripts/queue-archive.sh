#!/usr/bin/env bash
set -euo pipefail

public_only=$1
shift

endpoint="repos/$GITHUB_REPOSITORY/actions/workflows/pages.yml/runs"
for status in pending queued requested waiting; do
  runs=$(gh api --method GET "$endpoint" --paginate \
    -f branch=main -f status="$status" -F per_page=100 \
    --jq '.workflow_runs[] | select(.event != "push") | .id')
  while IFS= read -r run_id; do
    if [[ -n "$run_id" && "$run_id" != "$GITHUB_RUN_ID" ]]; then
      printf 'Archivlauf %s ist bereits eingereiht.\n' "$run_id"
      exit 0
    fi
  done <<< "$runs"
done

gh workflow run pages.yml --repo "$GITHUB_REPOSITORY" --ref main \
  --field "public_only=$public_only" "$@"
