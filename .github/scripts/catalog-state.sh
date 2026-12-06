#!/usr/bin/env bash
set -euo pipefail

mode=${2:-sfw}
catalog_args=()
case "$mode" in
  sfw)
    tag=bildspur-catalog-v1
    db=data/bildspur.sqlite
    title='Bildspur-SFW-Index'
    ;;
  shared)
    tag=bildspur-shared-catalog-v1
    db=data/bildspur-shared.sqlite
    title='Bildspur-Index für alle Kategorien'
    catalog_args+=(--shared)
    ;;
  *)
    echo 'Unbekannter Indexmodus.' >&2
    exit 2
    ;;
esac
state="data/.release-checkpoint-$mode"
release_api="repos/${GITHUB_REPOSITORY}/releases/tags/${tag}"
mkdir -p "$state"

case "${1:-}" in
  restore)
    if ! gh api "$release_api" > "$state/release.json" 2> "$state/error"; then
      if grep -Fq '(HTTP 404)' "$state/error"; then exit 0; fi
      cat "$state/error" >&2
      exit 1
    fi
    touch "$state/exists"
    jq -r '[.assets[] | select(.state == "uploaded" and (.name | test("^catalog-[ab]\\.sqlite\\.gz$"))) ]
      | sort_by([.created_at, .id]) | reverse | .[].name' "$state/release.json" > "$state/assets"
    if [[ ! -s "$state/assets" ]]; then exit 0; fi

    while IFS= read -r asset; do
      if gh release download "$tag" --repo "$GITHUB_REPOSITORY" --pattern "$asset" --output "$state/restore.gz" --clobber &&
          gzip --decompress --stdout -- "$state/restore.gz" > "$db" &&
          node tools/catalog.mjs verify "${catalog_args[@]}"; then
        printf '%s\n' "$asset" > "$state/active"
        sha256sum "$db" | cut -d ' ' -f1 > "$state/digest"
        exit 0
      fi
      printf '::warning::Index-Checkpoint %s konnte nicht wiederhergestellt werden.\n' "$asset"
    done < "$state/assets"
    echo 'Kein intakter Index-Checkpoint verfügbar.' >&2
    exit 1
    ;;
  save)
    node tools/catalog.mjs verify "${catalog_args[@]}"
    previous=$(cat "$state/digest" 2>/dev/null || true)
    current=$(sha256sum "$db" | cut -d ' ' -f1)
    if [[ "$previous" == "$current" ]]; then exit 0; fi
    active=$(cat "$state/active" 2>/dev/null || true)
    asset=catalog-a.sqlite.gz
    if [[ "$active" == "$asset" ]]; then asset=catalog-b.sqlite.gz; fi
    archive="$state/$asset"
    gzip --fast --no-name --stdout -- "$db" > "$archive"

    # Replace the inactive slot so the last valid checkpoint survives an interrupted upload.
    if [[ -f "$state/exists" ]]; then
      gh release upload "$tag" "$archive" --repo "$GITHUB_REPOSITORY" --clobber
    else
      gh release create "$tag" "$archive" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" \
        --prerelease --latest=false --title "$title" \
        --notes 'Automatische Checkpoints mit Bild-Hashes, Post-IDs, Indexdaten und Importfortschritt.'
    fi
    ;;
  *)
    echo 'Verwendung: catalog-state.sh restore|save [sfw|shared]' >&2
    exit 2
    ;;
esac
