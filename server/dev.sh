#!/usr/bin/env bash
# Dev server (Windows Git Bash / Linux / macOS). Usage: ./dev.sh
# Defaults suit a Windows box with the media share mapped as V:; override any GIFSLOP_* var.
cd "$(dirname "$0")"
# ffmpeg from winget (Gyan.FFmpeg) if it isn't on PATH already
if ! command -v ffmpeg >/dev/null 2>&1 && [ -n "${LOCALAPPDATA:-}" ]; then
  for d in "$(cygpath -u "$LOCALAPPDATA" 2>/dev/null)"/Microsoft/WinGet/Packages/Gyan.FFmpeg*/ffmpeg-*/bin; do
    [ -d "$d" ] && export PATH="$PATH:$d" && break
  done
fi
export GIFSLOP_MEDIA_ROOT="${GIFSLOP_MEDIA_ROOT:-V:/}"
export GIFSLOP_LIBRARIES="${GIFSLOP_LIBRARIES:-TV,Movies}"
export GIFSLOP_DATA_DIR="${GIFSLOP_DATA_DIR:-../data}"
# GPU worker (github.com/dan-kirberger/workhorse) on this same machine, checked out next to this repo
if [ -f ../../workhorse/.env ]; then
  export GIFSLOP_GPU_URL="${GIFSLOP_GPU_URL:-http://localhost:8770}"
  export GIFSLOP_GPU_TOKEN="${GIFSLOP_GPU_TOKEN:-$(sed -n 's/^WORKHORSE_TOKEN=//p' ../../workhorse/.env | tr -d '\r')}"
fi
exec uv run uvicorn gifslop.main:app --host 0.0.0.0 --port "${PORT:-8000}" "$@"
