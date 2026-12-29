---
"obsidian-e2e": patch
---

`capture record` with the x11 backend no longer fails good takes with "Encoded duration ... does not match wall-clock". It guessed the start of a take from ffmpeg's first progress report, which comes several frames after the first grab, and it kept the frames grabbed after the stop. Videos ran 0.3 to 0.4 s long at 10 fps, and takes at 5 fps or less always failed. The start is now the timestamp of the first frame, and the video ends at the stop time.
