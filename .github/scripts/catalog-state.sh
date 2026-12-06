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
work=$(mktemp -d "$state/work.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
part_bytes=$((1024 ** 3))
block_bytes=$((4 * 1024 ** 2))
max_parts=400

digest() {
  local result
  result=$(sha256sum -- "$1") || return 1
  printf '%s\n' "${result%% *}"
}

download() {
  local name=$1 target=$2 expected=${3:-0} limit=$4 id bytes
  read -r id bytes < <(jq -r --arg name "$name" '.[$name] | [.id, .size] | @tsv' "$work/assets.json") || return 1
  [[ "$id" =~ ^[1-9][0-9]*$ && "$bytes" =~ ^[1-9][0-9]*$ ]] || return 1
  (( bytes <= limit && (expected == 0 || bytes == expected) )) || return 1
  gh api "repos/${GITHUB_REPOSITORY}/releases/assets/$id" -H 'Accept: application/octet-stream' |
    head -c "$((bytes + 1))" > "$target" || return 1
  [[ $(wc -c < "$target") -eq "$bytes" ]]
}

stream_parts() {
  local slot=$1 i=0 bytes checksum name
  while IFS=$'\t' read -r bytes checksum; do
    printf -v name 'catalog-%s.part-%04d.bin' "$slot" "$i"
    download "$name" "$work/part" "$bytes" "$part_bytes" || return 1
    [[ $(digest "$work/part") == "$checksum" ]] || return 1
    cat -- "$work/part" || return 1
    rm -- "$work/part" || return 1
    i=$((i + 1))
  done < <(jq -r '.parts[] | [.bytes, .sha256] | @tsv' "$work/manifest.json")
}

restore_parts() {
  local asset=$1 slot bytes checksum
  slot=${asset#catalog-}
  slot=${slot%%.*}
  download "$asset" "$work/manifest.json" 0 65536 || return 1
  jq -e --arg slot "$slot" --argjson cap "$part_bytes" --argjson max "$max_parts" '
    def checksum: type == "string" and length == 64 and test("^[0-9a-f]{64}$");
    def bytes($cap): type == "number" and . == floor and . > 0 and . <= $cap;
    .format == "bildspur-catalog-pieces-1" and .slot == $slot and
    (.bytes | bytes(1099511627776)) and (.sha256 | checksum) and
    (.parts | type == "array" and length > 0 and length <= $max and
      all(.[]; (.bytes | bytes($cap)) and (.sha256 | checksum)) and all(.[0:-1][]; .bytes == $cap))
  ' "$work/manifest.json" > /dev/null || return 1
  read -r bytes checksum < <(jq -r '[.bytes, .sha256] | @tsv' "$work/manifest.json") || return 1
  stream_parts "$slot" | gzip --decompress --stdout | head -c "$((bytes + 1))" > "$work/database" || return 1
  [[ $(wc -c < "$work/database") -eq "$bytes" && $(digest "$work/database") == "$checksum" ]]
}

restore_legacy() {
  download "$1" "$work/legacy.gz" 0 "$((2 * 1024 ** 3 - 1))" || return 1
  gzip --decompress --stdout -- "$work/legacy.gz" > "$work/database"
}

publish_parts() {
  local slot=$1 current=$2 i=0 bytes checksum reader compressor name
  mkfifo -- "$work/gzip"
  gzip --fast --no-name --stdout -- "$db" > "$work/gzip" &
  compressor=$!
  exec {reader}< "$work/gzip"
  while :; do
    printf -v name 'catalog-%s.part-%04d.bin' "$slot" "$i"
    dd iflag=fullblock bs="$block_bytes" count="$((part_bytes / block_bytes))" status=none <&"$reader" > "$work/$name"
    bytes=$(wc -c < "$work/$name")
    if (( bytes == 0 )); then break; fi
    if (( i >= max_parts )); then
      echo 'Der Index-Checkpoint hat zu viele Teile.' >&2
      return 1
    fi
    checksum=$(digest "$work/$name")
    gh release upload "$tag" "$work/$name" --repo "$GITHUB_REPOSITORY" --clobber
    jq -cn --argjson bytes "$bytes" --arg sha256 "$checksum" '{bytes: $bytes, sha256: $sha256}' >> "$work/parts.ndjson"
    rm -- "$work/$name"
    i=$((i + 1))
  done
  exec {reader}<&-
  wait "$compressor"
  bytes=$(wc -c < "$db")
  name="catalog-$slot.parts.json"
  jq -cs --arg slot "$slot" --argjson bytes "$bytes" --arg sha256 "$current" \
    '{format: "bildspur-catalog-pieces-1", slot: $slot, bytes: $bytes, sha256: $sha256, parts: .}' \
    "$work/parts.ndjson" > "$work/$name"
  # A slot is discoverable only after its complete manifest is uploaded.
  gh release upload "$tag" "$work/$name" --repo "$GITHUB_REPOSITORY" --clobber
}

case "${1:-}" in
  restore)
    if ! gh api "$release_api" > "$work/release.json" 2> "$work/error"; then
      if grep -Fq '(HTTP 404)' "$work/error"; then exit 0; fi
      cat "$work/error" >&2
      exit 1
    fi
    touch "$state/exists"
    release_id=$(jq -er '.id | select(type == "number" and . > 0 and . == floor)' "$work/release.json")
    gh api "repos/${GITHUB_REPOSITORY}/releases/$release_id/assets?per_page=100" --paginate --slurp > "$work/pages.json"
    jq 'add | map(select(.state == "uploaded")) | INDEX(.name)' "$work/pages.json" > "$work/assets.json"
    jq -r '[.[] | select(.name | test("^catalog-[ab]\\.(sqlite\\.gz|parts\\.json)$"))]
      | sort_by([.created_at, .id]) | reverse | .[].name' "$work/assets.json" > "$work/candidates"
    if [[ ! -s "$work/candidates" ]]; then exit 0; fi

    while IFS= read -r asset; do
      restore=restore_parts
      if [[ "$asset" == *.sqlite.gz ]]; then restore=restore_legacy; fi
      if "$restore" "$asset" &&
          node --input-type=module -e 'import {verifyCatalog} from "./tools/catalog.mjs";
            verifyCatalog(process.argv[1], {shared: process.argv[2] === "shared"});' "$work/database" "$mode"; then
        mv -- "$work/database" "$db"
        printf '%s\n' "$asset" > "$state/active"
        digest "$db" > "$state/digest"
        exit 0
      fi
      printf '::warning::Index-Checkpoint %s konnte nicht wiederhergestellt werden.\n' "$asset"
      rm -f -- "$work/database" "$work/legacy.gz" "$work/part"
    done < "$work/candidates"
    echo 'Kein intakter Index-Checkpoint verfügbar.' >&2
    exit 1
    ;;
  save)
    node tools/catalog.mjs verify "${catalog_args[@]}"
    previous=$(cat "$state/digest" 2>/dev/null || true)
    current=$(digest "$db")
    if [[ "$previous" == "$current" ]]; then exit 0; fi
    active=$(cat "$state/active" 2>/dev/null || true)
    slot=a
    if [[ "$active" == catalog-a.* ]]; then slot=b; fi
    if [[ ! -f "$state/exists" ]]; then
      gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" \
        --prerelease --latest=false --title "$title" \
        --notes 'Automatische Checkpoints mit Bild-Hashes, Post-IDs, Indexdaten und Importfortschritt.'
      touch "$state/exists"
    fi
    publish_parts "$slot" "$current"
    printf 'catalog-%s.parts.json\n' "$slot" > "$state/active"
    printf '%s\n' "$current" > "$state/digest"
    ;;
  *)
    echo 'Verwendung: catalog-state.sh restore|save [sfw|shared]' >&2
    exit 2
    ;;
esac
