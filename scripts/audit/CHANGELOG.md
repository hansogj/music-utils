# @hansogj/music-audit

## 0.12.1

### Patch Changes

- 7d9e1b6: All credits are offered as the artist name (and the Enter / `--auto` default) however many artists Discogs credits, as long as they fit a folder name (255 bytes), instead of only up to 3 names and 60 characters.
- c272d14: The disc start prompt ("Disc 3∕3 starts at release track (1–20)") shows `[s] Skip` and `[o] Start album over`; a number outside the release asks again instead of skipping silently.

## 0.12.0

### Minor Changes

- 20ae37c: Artist names differ: with several credited artists that make a folder name, all credits are the default (Enter and `--auto`), `[d]` Discogs' first artist (`a` still works).

### Patch Changes

- 19d13bb: Piped answers that run out end the repair as a confirmed `q` (folder rename agreed to, session summary, exit 0) instead of "Fatal: readline was closed", or a silent exit at the first prompt.

## 0.11.0

### Minor Changes

- aa507fa: Artist under the wrong letter folder: `[2]` keeps the album where it is and goes on; noted in info.txt (`letter kept: F (expected D)`), so later audits don't raise it again.

### Patch Changes

- aa507fa: "Den" is a known article: the letter check files "Den Flygande Bokrullen" under F, and `artist.articles` lists it by default.

## 0.10.0

### Minor Changes

- b03225e: A Discogs master without a year no longer gives a reissue's year as the "original release": the earliest version's year is used, and when it differs from the folder's the year question says the master has no year, with Enter keeping the folder's year (`[k]` keep / `[d]` Discogs' year). The year check doesn't flag such albums against a reissue's year.

## 0.9.0

### Minor Changes

- a278a9d: `--auto` tags from the ★ hit at a title match of 95% or more (was 100%), still with exactly as many tracks as the folder, when no hit from another album is within 10 points.
- bc9f140: The Discogs search looks for CD releases first (10 hits), and searches every format as well only when no CD hit has a master, so a CD is no longer buried under vinyl reissues.

## 0.8.0

### Minor Changes

- 020d2de: "N issue(s) not fixed" at the end of an album lists the issues left, one line each.

### Patch Changes

- a715ec3: Dotted parts among plain numbers ("9", "10.1", "10.2") are read as one disc, not disc 10, and title pairing joins dotted parts and plain tracks titled as parts ("Northern Lands Part I" / "Part II") held in one file.
- 267ba78: Discogs positions that are track ranges ("1-7", "8-9", "10-16") are read as one disc, not as disc-track, and a track split over up to 12 files is paired by title ("Signal 66, Part 1" … "Part 7" → "Signal 66 (Part n)").

## 0.7.0

### Minor Changes

- 75e6234: Discogs tagging with another track count pairs the files by title first: lettered tracks (3a–3c) in one file are joined ("A / B / C"), one track split over files becomes "Title (Part n)". Shown side by side and asked; `--auto` takes it when every row is a sure match.

## 0.6.0

### Minor Changes

- e14b2ee: `--root` takes a glob, quoted or expanded by the shell (`--root '/music/M/Magma*'`), or several paths: every folder matched is walked in one run.

## 0.5.0

### Minor Changes

- b94c6be: WAV files: a folder with `.wav` files is an album now (it was skipped), with the issue `WAV_FILES`. Repair converts them to FLAC first (`flac --verify`, `flac --test`, then the WAV files deleted; `--auto` too), a `[wav]` folder bracket becomes `[flac]`, and the album goes on to Discogs tagging.

## 0.4.0

### Minor Changes

- a2dc909: Repair's Discogs-first menu, one option a line: `[1]` tags from the suggested release without the release ID prompt, `[2]` asks for another release ID (`b` for the list), `[l]` lists the album folder like `tree` (sizes, cover marked), `[p]` pastes the tracklist, `[x]` (was `[f]`) goes to the issues one by one.

## 0.3.0

### Minor Changes

- 03f1cd4: music-audit gets versions and release tags of its own (`@hansogj/music-audit@0.3.0`), from changesets like the published packages. `--version` shows the release ("0.3.0"); past it, the commits since and the commit that runs ("0.3.0+2 (c41201f, main, 2026-12-05)").

## 0.2.0

### Minor Changes

- 8041e20: Initial publish of music-audit CLI - library audit, interactive repair, Discogs enrichment, and streaming scan.
