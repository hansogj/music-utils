import { splitChangeset } from '../info-txt.js';
import type { AlbumLayout, Issue, OriginalYear, TrackInfo } from '../types.js';

const FOLDER_YEAR = /^(\d{4})\s+/;

const yearOf = (value?: string): string | undefined => value?.match(/\d{4}/)?.[0];

export function folderYear(albumFolder: string): string | undefined {
  return albumFolder.match(FOLDER_YEAR)?.[1];
}

// "1989 In Rock" → "1970 In Rock"; a folder without a year prefix gets one.
export function withFolderYear(albumFolder: string, year: string): string {
  return FOLDER_YEAR.test(albumFolder) ? albumFolder.replace(FOLDER_YEAR, `${year} `) : `${year} ${albumFolder}`;
}

// Returns the Discogs release ID to look up, or undefined when no lookup is needed:
// untagged albums, and albums already tagged with a consistent ORIGINALDATE (which
// only this tool writes, from the master year) are skipped to save API calls.
export function originalYearLookupId(layout: AlbumLayout, tracks: TrackInfo[]): string | undefined {
  const releaseId = tracks.map((t) => t.tags.discogsReleaseId?.trim()).find(Boolean);
  if (!releaseId) return undefined;
  const original = tracks.map((t) => yearOf(t.tags.originalYear)).find(Boolean);
  const consistent =
    original !== undefined &&
    folderYear(layout.albumFolder) === original &&
    tracks.every((t) => yearOf(t.tags.year) === original && yearOf(t.tags.originalYear) === original);
  return consistent ? undefined : releaseId;
}

// The years the user kept against Discogs: "year kept: 2005 (original 2002)" lines in
// info.txt's Changeset (noteYearKept() in repair/folder.ts).
export function keptYears(infoTxt?: string): Set<string> {
  const entries = infoTxt ? splitChangeset(infoTxt).entries : [];
  return new Set(entries.flatMap((e) => e.match(/year kept: (\d{4})/)?.[1] ?? []));
}

export function checkOriginalYear(
  layout: AlbumLayout,
  tracks: TrackInfo[],
  original?: OriginalYear,
  infoTxt?: string,
): Issue[] {
  if (!original?.year) return [];
  // A master without a year whose versions give none either: the release's own year is a
  // reissue's, not the original.
  if (original.masterId && original.yearSource === 'release') return [];
  const inFolder = folderYear(layout.albumFolder);
  const inTags = [...new Set(tracks.map((t) => yearOf(t.tags.year)).filter((y): y is string => !!y))];
  // A missing folder year is MISSING_YEAR_PREFIX's job; only flag years that are wrong, and
  // not one the user kept.
  const kept = keptYears(infoTxt);
  const wrong = [
    ...new Set([inFolder, ...inTags].filter((y): y is string => !!y && y !== original.year && !kept.has(y))),
  ];
  if (wrong.length === 0) return [];

  const source = !original.masterId
    ? `release r${original.releaseId}`
    : original.yearSource === 'versions'
      ? `earliest version of master m${original.masterId}`
      : `master m${original.masterId}`;
  const renamed =
    inFolder && inFolder !== original.year ? withFolderYear(layout.albumFolder, original.year) : undefined;
  return [
    {
      severity: 'HIGH',
      code: 'YEAR_NOT_ORIGINAL',
      message: `Year ${wrong.join('/')} is not the original release year ${original.year} (${source})`,
      suggestion: `Set DATE/ORIGINALDATE to ${original.year}${renamed ? ` and rename folder to "${renamed}"` : ''}`,
    },
  ];
}
