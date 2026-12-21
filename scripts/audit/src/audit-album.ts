import fs from 'node:fs/promises';
import path from 'node:path';

import { checkArtistFolder } from './checks/artist.js';
import { checkDiscogsIds, knownReleaseId } from './checks/discogs-ids.js';
import { checkDiscNumbers, checkSetReleases } from './checks/discs.js';
import { checkDuplicates } from './checks/duplicates.js';
import { checkFolderFormat } from './checks/folder.js';
import { checkNameTagMatch, matchNames, parseNameFromFilename, parseTrackNames } from './checks/names.js';
import { checkTags } from './checks/tags.js';
import { checkUnsafeNames } from './checks/unsafe-names.js';
import { checkOriginalYear, originalYearLookupId } from './checks/year.js';
import { checkCovers, coverFromSiblingDisc, tidyCoverFiles } from './cover.js';
import { siblingDiscs } from './disc-siblings.js';
import { discOfFolder } from './disc-split.js';
import { discogsCoverSource, fetchOriginalYear, searchDiscogs } from './discogs.js';
import { appendChangeset, writeInfoTxtFromTags } from './info-txt.js';
import { readTags } from './tags.js';
import type { AlbumAudit, AlbumLayout, Issue, TrackInfo } from './types.js';
import { listMusicFiles } from './walk.js';
import { checkWavFiles, listWavFiles } from './wav.js';

export interface AuditAlbumOptions {
  token?: string;
  // No Discogs calls at all.
  skipDiscogs?: boolean;
  // Search Discogs for release suggestions (only for albums with issues unless searchAlways).
  // Off for a repair re-scan, which keeps the suggestions from the first scan.
  search?: boolean;
  searchAlways?: boolean;
  // Search for albums without a Discogs release ID too, whatever their issues (repair:
  // such an album is tagged from Discogs first).
  searchUntagged?: boolean;
  // Opt-in original-year check (needs Discogs; cached on disk).
  checkYears?: boolean;
  // Repair mode only: write a basic info.txt from tags when the album has none.
  writeInfo?: boolean;
  // cover.jpg in the album and artist folders; compared with the Discogs cover when
  // Discogs is on (hashes cached on disk).
  checkCovers?: boolean;
  // Repair mode only, with checkCovers: one cover file per album folder before the checks
  // (folder.jpg alone → cover.jpg; folder.jpg the same image as cover.jpg → removed).
  tidyCovers?: boolean;
}

export async function readTracks(layout: AlbumLayout): Promise<TrackInfo[]> {
  const files = await listMusicFiles(layout.albumPath);
  const tracks: TrackInfo[] = [];
  const names = files.map((f) => f.name);

  for (const { name, ext } of files) {
    const filePath = path.join(layout.albumPath, name);
    const { tags, error } = await readTags(filePath, ext);
    tracks.push({
      filePath,
      fileName: name,
      ext,
      tags,
      parsedName: parseNameFromFilename(name, names),
      tagReadError: error,
    });
  }

  return tracks;
}

export async function auditAlbum(layout: AlbumLayout, opts: AuditAlbumOptions = {}): Promise<AlbumAudit> {
  const {
    token,
    skipDiscogs = false,
    search = true,
    searchAlways = false,
    searchUntagged = false,
    checkYears = false,
    writeInfo = false,
    checkCovers: covers = false,
    tidyCovers = false,
  } = opts;
  const tracks = await readTracks(layout);
  const coverChanges = covers && tidyCovers ? await tidyCoverFiles(layout.albumPath).catch(() => []) : [];
  // A disc folder without a cover gets the set's, when it is the Discogs cover.
  if (covers && tidyCovers && !skipDiscogs && token)
    coverChanges.push(
      ...(await coverFromSiblingDisc(layout, tracks, discogsCoverSource(token)).catch(() => [] as string[])),
    );
  const wavs = await listWavFiles(layout.albumPath);
  const issues: Issue[] = [];

  const infoTxt = await fs.readFile(path.join(layout.albumPath, 'info.txt'), 'utf8').catch(() => undefined);

  issues.push(...checkWavFiles(wavs));
  issues.push(...checkFolderFormat(layout, infoTxt));
  issues.push(...checkUnsafeNames(layout, tracks));

  // Consolidate tag issues to album level so repair only prompts once per album.
  const perTrackTagIssues = tracks.flatMap((t) => checkTags(t));
  const noTagTracks = perTrackTagIssues.filter((i) => i.code === 'NO_TAGS').map((i) => i.file!);
  const missingTagTracks = perTrackTagIssues.filter((i) => i.code === 'MISSING_TAGS').map((i) => i.file!);
  if (noTagTracks.length > 0)
    issues.push({ severity: 'HIGH', code: 'NO_TAGS', message: `${noTagTracks.length} track(s) have no tags` });
  if (missingTagTracks.length > 0)
    issues.push({
      severity: 'HIGH',
      code: 'MISSING_TAGS',
      message: `${missingTagTracks.length} track(s) have missing tags`,
    });
  issues.push(...perTrackTagIssues.filter((i) => i.code !== 'NO_TAGS' && i.code !== 'MISSING_TAGS'));

  for (const t of tracks) issues.push(...checkNameTagMatch(t));
  issues.push(...checkDuplicates(tracks));
  issues.push(...checkDiscogsIds(tracks));
  issues.push(...checkArtistFolder(layout, tracks));
  issues.push(...checkDiscNumbers(tracks));
  if (covers)
    issues.push(...(await checkCovers(layout, tracks, !skipDiscogs && token ? discogsCoverSource(token) : undefined)));

  const releaseId = knownReleaseId(tracks, infoTxt);
  // A "(Disc n∕m)" folder: the other discs of the set should be tagged from the same release.
  const ownDisc = discOfFolder(layout.albumFolder);
  if (ownDisc.noOfDiscs > 1) issues.push(...checkSetReleases(ownDisc.disc, releaseId, await siblingDiscs(layout)));

  let discogsResults = undefined;
  if (search && !skipDiscogs && token && (issues.length > 0 || searchAlways || (searchUntagged && !releaseId))) {
    try {
      // WAV files count by their names: the search's suggestions are kept after the conversion.
      const localNames = [...matchNames(tracks), ...parseTrackNames(wavs).map((p) => p.title ?? '')].filter(Boolean);
      discogsResults = await searchDiscogs(layout.artistName, layout.albumFolder, token, localNames);
    } catch {
      // Discogs rate-limit or network — silently skip per-album
    }
  }

  // Opt-in (--check-years / MUSIC_AUDIT_CHECK_YEARS): albums already tagged with a Discogs
  // release ID get their year checked against the original (master) year. Off by default
  // because it sends every tagged release ID to Discogs. Runs after the search so it
  // doesn't trigger one.
  let originalYear = undefined;
  const lookupId = checkYears && !skipDiscogs && token ? originalYearLookupId(layout, tracks) : undefined;
  if (lookupId && token) {
    try {
      originalYear = await fetchOriginalYear(lookupId, token);
      issues.push(...checkOriginalYear(layout, tracks, originalYear, infoTxt));
    } catch {
      // Discogs rate-limit or network — silently skip per-album
    }
  }

  // Repair mode only (report mode never writes): generate a basic info.txt from tags if none
  // exists yet. Discogs tagging will overwrite it with a richer version.
  if (writeInfo && tracks.length > 0 && infoTxt === undefined) {
    await writeInfoTxtFromTags(layout.albumPath, tracks).catch(() => {});
  }
  for (const change of coverChanges) await appendChangeset(layout.albumPath, change).catch(() => {});

  return { layout, tracks, issues, discogsResults, originalYear, ...(releaseId ? { releaseId } : {}) };
}
