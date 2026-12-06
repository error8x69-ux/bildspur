#!/usr/bin/env bash
set -euo pipefail
set +x

bildspur_session=${BILDSPUR_PR0_SESSION:-}
export -n bildspur_session
unset BILDSPUR_PR0_SESSION

mode=${CATALOG_MODE:-sfw}
db=data/bildspur.sqlite
if [[ "$mode" == shared ]]; then
  db=data/bildspur-shared.sqlite
  if [[ -z "$bildspur_session" ]]; then
    echo '::warning::Die Import-Sitzung fehlt. Bildspur verwendet den zuletzt gesicherten gemeinsamen Index.'
    exit 0
  fi
fi

event=${GITHUB_EVENT_NAME:-workflow_dispatch}
pages=${HISTORY_PAGES:-}
video_seconds=${VIDEO_SECONDS:-2200}
if [[ -n "$pages" && ! "$pages" =~ ^(0|[1-9][0-9]?|100)$ ]]; then
  echo 'history_pages muss eine ganze Zahl zwischen 0 und 100 sein.' >&2
  exit 1
fi
if [[ ! "$video_seconds" =~ ^[1-9][0-9]{0,3}$ ]] || (( video_seconds > 2200 )); then
  echo 'video_seconds muss eine ganze Zahl zwischen 1 und 2200 sein.' >&2
  exit 1
fi

image_seconds=1000
if [[ "$event" == push ]]; then
  if [[ -f "$db" ]]; then exit 0; fi
  pages=2
  image_seconds=120
elif [[ "$event" == schedule ]]; then
  pages=100
else
  pages=${pages:-24}
fi

plan=$(node tools/import-plan.mjs "$db")
read -r first image_state resume_at <<< "$plan"
if [[ "$first" == paused ]]; then
  printf 'pr0gramm-Import pausiert bis %s.\n' "$resume_at"
  exit 0
fi
if [[ "$image_state" == initial && "$pages" == 0 ]]; then pages=24; fi

catalog() {
  local action=$1
  shift
  if [[ "$mode" == shared ]]; then
    printf '%s\n' "$bildspur_session" | node tools/catalog.mjs "$action" --shared --cookie-stdin "$@"
  else
    node tools/catalog.mjs "$action" "$@"
  fi
}

images() {
  if [[ "$image_state" == refresh ]] && ! catalog scan --refresh --pages 24 --seconds 450; then
    echo '::warning::Aktualisierung unterbrochen. Der vorhandene Index bleibt verfügbar.'
    return
  fi
  if [[ "$pages" != 0 ]] && ! catalog scan --pages "$pages" --seconds "$image_seconds"; then
    echo '::warning::Historischer Bildimport unterbrochen. Gespeicherte Seiten bleiben im Index.'
  fi
}

videos() {
  if [[ "$mode" != shared || "$event" == push || ! -f "$db" ]]; then return; fi
  if ! catalog videos --pages 100 --seconds "$video_seconds"; then
    echo '::warning::Videoimport unterbrochen. Die gespeicherte Warteschlange wird beim nächsten Lauf fortgesetzt.'
  fi
}

if [[ "$first" == videos ]]; then
  videos
  images
else
  images
  videos
fi
