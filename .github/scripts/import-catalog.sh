#!/usr/bin/env bash
set -euo pipefail
set +x

bildspur_session=${BILDSPUR_PR0_SESSION:-}
export -n bildspur_session
unset BILDSPUR_PR0_SESSION

mode=${CATALOG_MODE:-sfw}
event=${GITHUB_EVENT_NAME:-workflow_dispatch}
rate_probe=${RATE_PROBE:-false}
public_only=${PUBLIC_ONLY:-false}
if [[ "$mode" == shared && -z "$bildspur_session" ]]; then public_only=true; fi
if [[ "$public_only" == true && "$mode" != shared ]]; then
  echo 'Der öffentliche Archivimport benötigt den gemeinsamen Index.' >&2
  exit 1
fi
if [[ "$rate_probe" == true && ( "$event" != workflow_dispatch || "$mode" != shared || "$public_only" == true ) ]]; then
  echo 'Der Importtempo-Test benötigt einen manuellen Lauf mit eingerichteter gemeinsamer pr0gramm-Sitzung.' >&2
  exit 1
fi
db=data/bildspur.sqlite
if [[ "$mode" == shared ]]; then db=data/bildspur-shared.sqlite; fi

pages=${HISTORY_PAGES:-}
video_seconds=${VIDEO_SECONDS:-10800}
if [[ -n "$pages" && ! "$pages" =~ ^(0|[1-9][0-9]?|100)$ ]]; then
  echo 'history_pages muss eine ganze Zahl zwischen 0 und 100 sein.' >&2
  exit 1
fi
if [[ ! "$video_seconds" =~ ^[1-9][0-9]{0,4}$ ]] || (( video_seconds > 10800 )); then
  echo 'video_seconds muss eine ganze Zahl zwischen 1 und 10800 sein.' >&2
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
  if [[ "$event" != workflow_dispatch || "$mode" != shared ]]; then exit 0; fi
  resume_seconds=$(date -u -d "$resume_at" +%s)
  wait_seconds=$((resume_seconds - $(date -u +%s) + 1))
  if (( wait_seconds > 3660 )); then
    echo '::warning::Die gespeicherte Pause überschreitet das Wartebudget. Dieser Lauf setzt den Archivimport aus.'
    if [[ "$rate_probe" == true ]]; then exit 1; fi
    exit 0
  fi
  if (( wait_seconds > 0 )); then
    echo 'Der Archivimport startet nach Ablauf der Wartezeit.'
    sleep "$wait_seconds"
  fi
fi
if [[ "$pages" == 0 && ( "$public_only" == true && ! -f "$db" || "$public_only" != true && "$image_state" == initial ) ]]; then pages=24; fi

catalog() {
  local action=$1
  shift
  if [[ "$public_only" == true ]]; then
    node tools/catalog.mjs "$action" --shared --sfw "$@"
  elif [[ "$mode" == shared ]]; then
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

if [[ "$mode" == shared && ( "$event" != push || "$public_only" == true ) ]]; then
  if [[ "$event" == push ]]; then video_seconds=$image_seconds; fi
  if [[ "$rate_probe" == true ]]; then
    catalog archive --pages "$pages" --probe-rate
  elif ! catalog archive --pages "$pages" --seconds "$video_seconds"; then
    echo '::warning::Archivimport unterbrochen. Der nächste Lauf setzt am gespeicherten Stand fort.'
  fi
else
  images
fi
