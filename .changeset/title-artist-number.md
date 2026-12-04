---
'@hansogj/discogs-item-lookup': minor
'@hansogj/music-utils': patch
---

Album and track titles that contain a credited artist's Discogs name lose its disambiguation number, as the artist name does: "SBB (3) Pamięć" by "SBB (3)" becomes "SBB Pamięć". Any other "(n)" in a title stays. New exports in `format`: `cleanTitleArtists()` and `cleanTracklistArtists()`; `lookupRelease()` (used by `mu rip`) applies them.
