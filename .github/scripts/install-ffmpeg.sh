#!/usr/bin/env bash
set -euo pipefail

# The test step checks this status before it starts the capture tests.
trap 'echo "$?" > "$RUNNER_TEMP/ffmpeg.status"' EXIT
if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then
  exit 0
fi
# Hosted runners often have usable package indexes already.
if ! sudo apt-get install -y --no-install-recommends ffmpeg; then
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends ffmpeg
fi
