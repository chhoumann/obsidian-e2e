#!/usr/bin/env bash
set -euo pipefail

# Only capture tests need the video tools. Let apt run during setup and other tests.
pnpm exec vp test --fileParallelism --maxWorkers=4 --exclude 'tests/capture/**'

until [[ -s "$RUNNER_TEMP/ffmpeg.status" ]]; do sleep 0.2; done
if [[ $(cat "$RUNNER_TEMP/ffmpeg.status") != 0 ]]; then
  cat "$RUNNER_TEMP/ffmpeg.log"
  exit 1
fi
pnpm exec vp test tests/capture/
