#!/usr/bin/env bash
set -euo pipefail

# Only capture tests need the video tools. Overlap apt with the other files.
install_ffmpeg() {
  if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
    return
  fi
  # Hosted runners often have usable package indexes already.
  if ! sudo apt-get install -y --no-install-recommends ffmpeg; then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends ffmpeg
  fi
}

install_ffmpeg &
installer=$!
pnpm exec vp test --fileParallelism --maxWorkers=4 --exclude 'tests/capture/**'
wait "$installer"
pnpm exec vp test tests/capture/
