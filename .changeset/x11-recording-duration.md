---
"obsidian-e2e": patch
---

`capture record` with the x11 backend no longer fails good takes with "Encoded duration ... does not match wall-clock". It guessed the start of a take from ffmpeg's first progress report, which comes several frames after the first grab, and it kept a varying number of frames grabbed after the stop. Videos ran 0.3 to 0.4 s long at 10 fps, and takes at 5 fps or less always failed. A take now runs from its first grab to the first one that has the final state of the screen, which some videos used to miss. `droppedFrames` counts the video frames that no grab fell in.
