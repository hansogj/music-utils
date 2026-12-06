---
'@hansogj/music-audit': minor
---

WAV files: a folder with `.wav` files is an album now (it was skipped), with the issue `WAV_FILES`. Repair converts them to FLAC first (`flac --verify`, `flac --test`, then the WAV files deleted; `--auto` too), a `[wav]` folder bracket becomes `[flac]`, and the album goes on to Discogs tagging.
