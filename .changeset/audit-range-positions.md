---
'@hansogj/music-audit': patch
---

Discogs positions that are track ranges ("1-7", "8-9", "10-16") are read as one disc, not as disc-track, and a track split over up to 12 files is paired by title ("Signal 66, Part 1" … "Part 7" → "Signal 66 (Part n)").
