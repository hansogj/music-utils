import fs from 'node:fs/promises';
import path from 'node:path';

import type { AlbumLayout, SkippedFolder } from './types.js';

// Albums set aside after a rename clash (clash.ts) at the library root; not part of the library.
export const HOLDING_DIR = '_duplicates';

// A folder holding this file is skipped, with everything below it: no checks, no Discogs,
// no repair. Its first line is the reason shown in the report. Written by beet-builder for
// albums another library covers, by repair's [i] Skip and ignore, or by hand.
export const IGNORE_MARKER = '.ignore-music-audit';

// Matches single-character letter/digit/symbol directories used in the [A-Z] layer
const LETTER_DIR_RE = /^[A-Z0-9#!@]$/i;
const MUSIC_EXTENSIONS = new Set(['.flac', '.mp3']);
// A folder with WAV files is an album too: it can't be tagged, but repair converts it (wav.ts).
const ALBUM_EXTENSIONS = new Set([...MUSIC_EXTENSIONS, '.wav']);

// Deepest album level searched below --root; generous so --root can sit high above the library.
const MAX_DEPTH = 10;

interface Crawl {
  albums: string[];
  skipped: SkippedFolder[];
  music: boolean; // this dir or anything below it holds music
}

// The marker's first line, or undefined when the folder has no marker.
async function markerReason(dir: string): Promise<string | undefined> {
  try {
    const text = await fs.readFile(path.join(dir, IGNORE_MARKER), 'utf8');
    return typeof text === 'string' ? text.split(/\r?\n/, 1)[0].trim() : undefined;
  } catch {
    return undefined;
  }
}

const skippedFolder = (dir: string, reason: string): SkippedFolder => ({ path: dir, skipped: true, reason });

// Post-order crawl, one readdir per directory. A dir with music is an album unless
// its subdirs hold music too — then it's an artist folder with stray loose tracks.
async function crawl(dir: string, depth: number): Promise<Crawl> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  // A marked folder isn't entered. It counts as music, so an artist folder with loose
  // tracks next to a marked album stays an artist folder, as without the marker.
  if (entries.some((e) => e.isFile() && e.name === IGNORE_MARKER)) {
    return { albums: [], skipped: [skippedFolder(dir, (await markerReason(dir)) ?? '')], music: true };
  }
  const ownMusic = entries.some((e) => e.isFile() && ALBUM_EXTENSIONS.has(path.extname(e.name).toLowerCase()));
  const subDirs =
    depth < MAX_DEPTH
      ? entries
          .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== HOLDING_DIR)
          .map((e) => e.name)
          .sort()
      : [];
  // Sibling readdirs run in parallel; libuv's threadpool bounds actual concurrency.
  const children = await Promise.all(subDirs.map((d) => crawl(path.join(dir, d), depth + 1)));
  const childMusic = children.some((c) => c.music);
  return {
    albums: ownMusic && !childMusic ? [dir] : children.flatMap((c) => c.albums),
    skipped: children.flatMap((c) => c.skipped),
    music: ownMusic || childMusic,
  };
}

// Album = folder with tracks, artist = its parent. The folder above the artist is a
// letter dir when single-char (even above --root, so WRONG_LETTER_DIR still works when
// --root is an artist or album), otherwise a group dir (e.g. country) if inside --root.
function toLayout(root: string, albumPath: string): AlbumLayout {
  const artistPath = path.dirname(albumPath);
  const groupPath = path.dirname(artistPath);
  const groupName = path.basename(groupPath);
  const groupInsideRoot = !path.relative(root, groupPath).startsWith('..') && groupPath !== root;
  return {
    ...(LETTER_DIR_RE.test(groupName) ? { letterDir: groupName } : groupInsideRoot ? { groupDir: groupName } : {}),
    artistName: path.basename(artistPath),
    albumFolder: path.basename(albumPath),
    albumPath,
  };
}

// The nearest folder above `dir` (not `dir` itself) with the marker, up to the file system root.
async function markedParent(dir: string): Promise<SkippedFolder | undefined> {
  const parent = path.dirname(dir);
  if (parent === dir) return undefined;
  const reason = await markerReason(parent);
  return reason !== undefined ? skippedFolder(parent, reason) : markedParent(parent);
}

export interface Walk {
  layouts: AlbumLayout[];
  skipped: SkippedFolder[]; // folders with the marker, in walk order; nothing below them is in `layouts`
}

// Works whether --root is an album, an artist, a library root, or a library root with
// a letter/country/other grouping layer above the artists. A marker in --root or a folder
// above it skips everything.
export async function walkLibrary(root: string): Promise<Walk> {
  const above = await markedParent(path.resolve(root));
  if (above) return { layouts: [], skipped: [above] };
  const { albums, skipped } = await crawl(root, 0);
  return { layouts: albums.map((albumPath) => toLayout(root, albumPath)), skipped };
}

// Repair's [i] Skip and ignore: mark an album so later runs leave it alone.
export async function writeIgnoreMarker(dir: string, reason: string): Promise<void> {
  await fs.writeFile(path.join(dir, IGNORE_MARKER), `${reason}\n`);
}

export const ignoredByHand = (date = new Date()) => `music-audit: ignored by hand ${date.toISOString().slice(0, 10)}`;

export function albumLocation({ letterDir, groupDir, artistName, albumFolder }: AlbumLayout): string {
  return [letterDir ?? groupDir, artistName, albumFolder].filter(Boolean).join('/');
}

export async function listMusicFiles(dir: string): Promise<{ name: string; ext: 'mp3' | 'flac' }[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && MUSIC_EXTENSIONS.has(path.extname(e.name).toLowerCase()))
    .map((e) => ({ name: e.name, ext: path.extname(e.name).slice(1).toLowerCase() as 'mp3' | 'flac' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
