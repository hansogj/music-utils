# @hansogj/music-utils

## 2.3.7

### Patch Changes

- aa507fa: "Den" is a known article: the letter check files "Den Flygande Bokrullen" under F, and `artist.articles` lists it by default.

## 2.3.6

### Patch Changes

- f4478f5: Album and track titles that contain a credited artist's Discogs name lose its disambiguation number, as the artist name does: "SBB (3) Pamięć" by "SBB (3)" becomes "SBB Pamięć". Any other "(n)" in a title stays. New exports in `format`: `cleanTitleArtists()` and `cleanTracklistArtists()`; `lookupRelease()` (used by `mu rip`) applies them.
- Updated dependencies [f4478f5]
  - @hansogj/discogs-item-lookup@1.8.0

## 2.3.5

### Patch Changes

- 30924fc: Bash completion: paths with spaces or `&` (`Simon\ ` + Tab) complete as they do for `ls`, and `music-utils audit` completes `--auto`, `--no-covers`, `--log <file>` and `--root=<dir>`.

## 2.3.4

### Patch Changes

- 55a3297: Bash completion for `music-utils audit`: `--view` (opens a saved music-audit report in the browser) instead of the removed `--ui`.

## 2.3.3

### Patch Changes

- d688aa1: `music-utils --version` (also `-v` and `version`) prints the installed version, and `help` shows it at the top.

## 2.3.2

### Patch Changes

- 5caf1f2: Album folder and track file names from Discogs titles are made safe like artist folders: `/`, `\` and `:` become ` - `, `* ? " < > |` are dropped, and trailing dots go ("Dexter Calling . . ." → "1961 Dexter Calling"), which an SMB share can't carry. Track file names were not cleaned at all before, nor the artist in them. Tags keep the titles as they are.

## 2.3.1

### Patch Changes

- 33a3e24: `music-utils rip` tags a Discogs suite whose parts are tracks of their own as "Suite; part", and when the disc holds another number of tracks than Discogs lists, reads the suites the way that fits before tagging. `tracks.txt` is read back from where it was written (it was read from `../../tracks.txt`, wrong with `libraryRoot`), and a multi-disc tracklist keeps a line break between discs.
- Updated dependencies [33a3e24]
  - @hansogj/discogs-item-lookup@1.7.0

## 2.3.0

### Minor Changes

- dcad32d: `music-utils rip` tags and files an album the way `music-audit` does after Discogs tagging:

  - When Discogs credits several artists, a list asks for the name (first credited artist, all credits, or typed). One name goes in the artist folder, `ARTIST`, `ALBUMARTIST` and `info.txt`.
  - The confirm step (rip, `tag album`) shows the release as a table, with the folder it goes to and the Discogs IDs, instead of a JSON dump.
  - FLAC tags also get `ORIGINALDATE`, `GENRE`, `COMMENT` (release URL), `DISCOGS_RELEASE_ID` and `DISCOGS_MASTER_ID`; `DISCTOTAL` replaces the old `DISCID=1/2` tag (removed when disc info is written).
  - MP3 tags get `TPE2` (album artist) too.
  - Tags keep titles as they are (`:` and `/` used to become `_`); folder names turn `/`, `\` and `:` into ` - `.
  - An `info.txt` with the Discogs tracklist, durations, composers, personnel and `Discogs-Release:` / `Discogs-Master:` / `Disc:` lines is written in the album folder (an existing one is kept).

### Patch Changes

- 539b092: Bash completion for `music-audit` no longer offers `--no-discogs`, which music-audit dropped: without a Discogs token it asks whether to go on offline.
- 658cde9: `music-utils rip` follows `artist.sortArticles` like `tag album`: with it on, the artist tags say "Beatles, The" while the artist folder and `info.txt` keep "The Beatles". The README now says that the setting changes the tags, not the folder name.
- Updated dependencies [71e7b99]
  - @hansogj/discogs-item-lookup@1.6.0

## 2.2.2

### Patch Changes

- ab8d1b5: Update dotenv to 18 and commander to 15. discogs-cover no longer prints dotenv's "injected env" line on start.
- 8e3c7db: Update dependencies: @hansogj/maybe 2.7.3, @hansogj/array.utils 3.0.2.
- Updated dependencies [ab8d1b5]
- Updated dependencies [8e3c7db]
  - @hansogj/discogs-cover@1.4.1
  - @hansogj/discogs-item-lookup@1.5.1

## 2.2.1

### Patch Changes

- 0e311f6: `music-utils completion bash` no longer emits completions for the pre-2.0 `music-utils-*` commands (removed in 2.0), completes `music-utils audit --check-years` / `--no-check-years`, and documents installing it for both `music-utils` and `mu`. The README now documents the `music-utils` subcommands instead of the old commands.

## 2.2.0

### Minor Changes

- 361f6f4: `mu rip` uses `@hansogj/discogs-item-lookup` 1.5.0: accepts master IDs (`m1439`), and names the album folder from the master's original year and title (a 1989 reissue of _In Rock_ rips to `Deep Purple/1970 Deep Purple In Rock`). The cover is fetched from the resolved release, so a master ID no longer reaches discogs-cover.
- 0f07abb: `artist.sortArticles` is now off by default: artist folders keep their article (`The Beatles`), matching a `Letter/Artist` library where the letter, not the name, drops the article. Set `"sortArticles": true` in `music-utils.config.json` to get `Beatles, The` back.

  When enabled, articles match in any case and keep the artist's own casing (`The Beatles` → `Beatles, The`, previously `Beatles, the`).

## 1.6.1

### Patch Changes

- 13736c7: Strip Discogs disambiguation numbers from artist names (e.g. "Area (6)" → "Area"), expose `totalDiscs` on `LookupResult` so multi-disc releases report the correct disc count even when a disc filter is applied, and add a startup version check to `music-utils-rip` that warns when a newer version is available on npm.
- Updated dependencies [13736c7]
  - @hansogj/discogs-item-lookup@1.4.0

## 1.6.0

### Minor Changes

- efec5fb: chore: update dependencies to latest minor versions

### Patch Changes

- Updated dependencies [efec5fb]
  - @hansogj/discogs-cover@1.4.0
  - @hansogj/discogs-item-lookup@1.3.0

## 1.5.2

### Patch Changes

- a62079c: fix: reject nonsensical `noOfDiscs < discNumber` in the disc-info prompt

  `music-utils-rip` (and any command that goes through `userDefinedPrompt`) now rejects a total-discs value smaller than the disc being ripped. Previously the prompt happily accepted "disc 2 of 1", which then produced a broken folder suffix like `(Disc 2∕1)` and downstream tag issues.

  Blank inputs (meaning "keep original") skip the check and fall back to the release's existing values, so you can leave either field alone without a spurious error.

  Also drops the dead `DEFINITE_ARTICLES` export from `constants.ts` (moved into `config.artist.articles` a while ago; still inlined into `BLACK_LIST_SIMILAR_WORD` for the similarity engine, which is intentionally decoupled from the sort-order transform).

## 1.5.1

### Patch Changes

- 15f1bd1: fix: validate config file types + ranges at load time

  `loadConfig` now runs a schema check after merging. Bad values in your `music-utils.config.json` or `~/.music-utilsrc.json` throw a `ConfigError` naming the offending path (e.g. `"flac.compressionLevel: expected 0–8, got 9"`) instead of silently passing through to a `flac` invocation, `parseInt`, or a template renderer.

  Checks:
  - All string keys are strings (`tracksFile`, `patterns.*`, `cover.filename`, `disc.separator`).
  - `libraryRoot` is a string or `undefined`.
  - `artist.sortArticles` is a boolean; `artist.articles` is a string array.
  - `flac.compressionLevel` is an integer in `0..8`.
  - `disc.separator` is non-empty and doesn't contain `/`.

  Behavior for valid configs (including the default) is unchanged. `ConfigError` and `validateConfig` are now exported from `@hansogj/music-utils/build/config` if you want to run the check yourself.

## 1.5.0

### Minor Changes

- cc89c8f: feat: three new config knobs — `cover.filename`, `disc.separator`, `flac.compressionLevel`

  Tier 2 of the config work started in PR #72. Three new keys:
  - **`cover.filename`** (default `"cover.jpg"`) — filename `music-utils-rip` and `music-utils-cover-photo` write for album art. Set to `"folder.jpg"` for the Windows convention, `"AlbumArt.jpg"` for other players.
  - **`disc.separator`** (default `"∕"` U+2215) — character between disc-number and total in multi-disc folder names (`Disc 1∕2`). Cannot be `/` (filesystem restriction). Common alternates: `-`, `_`. Also used when sanitizing strings containing `/` in tags/tracklists.
  - **`flac.compressionLevel`** (default `5`, range `0`–`8`) — passed to the `flac` CLI as `-<level>` during the WAV→FLAC conversion step in `music-utils-rip`.

  `patterns.discSuffix` gained a `{discSep}` token so overriding `disc.separator` also flows through the default suffix without also having to override the pattern.

  Housekeeping: removed the unused `COVER_FILE_RESOLUTION = 600` constant. It was declared but never plumbed into `discogs-cover`'s API (which doesn't accept a resolution parameter).

### Patch Changes

- 2d4c5fe: fix: `music-utils-rip` no longer asks "Is this right info? Y/N?" twice

  The rip flow was prompting for confirmation once after the Discogs lookup and again inside `tagAlbum` (which does its own `parseAlbumInfo` + `albumPrompt`). Rippers had to say "yes" twice for every disc.

  Fix: `tagAlbum` now accepts an optional pre-confirmed `Release` as its third argument. When supplied, it skips the internal path parsing and prompt entirely. `music-utils-rip` passes the already-confirmed `safeRelease` through, so the second prompt is skipped. The other four callers of `tagAlbum` (`bulk.tag.album`, `tag.album`, `tag.cover.album`, `tag.tracks`) don't pass the arg, so their behavior is unchanged.

## 1.4.0

### Minor Changes

- 25477db: add `music-utils-completion` — shell tab-completion for every CLI

  New bin `music-utils-completion bash` prints a bash completion script that covers all nine `music-utils-*` commands. Flag-name completion for everything, plus file/directory completion for path-valued flags (`-f`/`--fileName` completes files; `-A`/`-B` complete directories; `-a`/`--album` completes directories; positional args on `music-utils-bulk-*` complete directories).

  Install (session):

  ```
  source <(music-utils-completion bash)
  ```

  Install (persistent):

  ```
  music-utils-completion bash > ~/.local/share/bash-completion/completions/music-utils
  ```

  Zsh and fish are on the backlog.

## 1.3.33

### Patch Changes

- c8236c3: parallel cover-art fetch during `music-utils-rip`

  The Discogs cover fetch now starts as soon as we `chdir` into the album folder, in parallel with `cdparanoia`. Previously it was serialized after `cdparanoia` + WAV→FLAC + rename, which added seconds to the critical path for no reason (cover fetch is IO-bound on Discogs; the rip is IO-bound on the optical drive).

  Also fails soft: a Discogs error no longer aborts the rip. The error is logged and the rip continues — losing a 10-minute CD read to a transient Discogs blip is worse than shipping without a cover file.
