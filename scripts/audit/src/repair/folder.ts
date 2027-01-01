import fs from 'node:fs/promises';
import path from 'node:path';

import chalk from 'chalk';

import { unsortArtist, withoutArticle } from '../articles.js';
import { commonAlbumArtist, sameName } from '../checks/artist.js';
import { folderYear, withFolderYear } from '../checks/year.js';
import { type SiblingDisc, siblingDiscs } from '../disc-siblings.js';
import { moveAlbumToArtist } from '../folder-move.js';
import { appendChangeset } from '../info-txt.js';
import { sanitizeFilename, sanitizeTitle } from '../rename-plan.js';
import { type AlbumAudit, type AlbumLayout, type YearSource } from '../types.js';
import {
  albumSetKey,
  applyOldYear,
  auxPartOf,
  customAux,
  type OldYearAnswer,
  oldYearBracket,
  withAuxPart,
} from '../year-bracket.js';
import { moveResolvingClash, renameResolvingClash } from './clash.js';
import { ask } from './prompt.js';

// Album and artist folder renames: brackets, old-year bracket, the artist name to use,
// pending renames applied last, moves to another artist folder.

// The disc comes from a dNtNN file name, else from the folder ("(Disc 2∕2)" → 2).
export function albumMetaFromLayout(layout: AlbumLayout): {
  artist: string;
  album: string;
  year?: string;
  discNumber: string;
  noOfDiscs: string;
} {
  const { artistName, albumFolder } = layout;
  const year = albumFolder.match(/^(\d{4})\s+/)?.[1];
  const discMatch = albumFolder.match(/\(\s*[Dd]isc\s+(\d+)[∕/-](\d+)\s*\)/);
  return {
    artist: artistName,
    album: albumFolder
      .replace(/^\d{4}\s+/, '')
      .replace(/\s*\([^)]*\)\s*/g, '')
      .replace(/\s*\[[^\]]*\]\s*/g, '')
      .trim(),
    year,
    discNumber: discMatch?.[1] ?? '1',
    noOfDiscs: discMatch?.[2] ?? '1',
  };
}

// The album title as the folder has it: without year prefix, disc part and brackets, but
// with any other parentheses ("1976 Transformation (The Speed of Love) [FLAC]").
export function folderTitle(folder: string): string {
  return folder
    .replace(/^\d{4}\s+/, '')
    .replace(/\s*\(\s*[Dd]isc\s+\d+\s*[∕/-]\s*\d+\s*\)/, '')
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function musicFilesIn(dir: string): Promise<{ name: string; ext: 'flac' | 'mp3' }[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && /\.(flac|mp3)$/i.test(e.name))
    .map((e) => ({ name: e.name, ext: path.extname(e.name).slice(1).toLowerCase() as 'flac' | 'mp3' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Case and punctuation aside ("Give'em" = "Give 'Em"); letters of any script count, "ø" and
// "é" included ("Hønene" ≠ "Hnene").
export function normName(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

// "Dionysos [Canada]" → { name: "Dionysos", brackets: " [Canada]" }: the trailing [...] parts.
export function splitArtistBrackets(artist: string): { name: string; brackets: string } {
  const brackets = artist.match(/(\s*\[[^\]]*\])+\s*$/)?.[0] ?? '';
  return { name: artist.slice(0, artist.length - brackets.length).trim(), brackets: brackets.trimEnd() };
}

// The answers to a folder-rename prompt, applied once the album's other fixes are done.
// Only the targets are stored; the new names are built from the folder as it is then.
interface FolderRenamePlan {
  artist?: string;
  album?: string;
  year?: string;
  oldYear?: OldYearAnswer; // the old year kept as an aux bracket: "live 1978"
  aux?: string; // the folder's brackets, edited after a skip: "[FLAC] [bootleg]"
}

// Adds to the album's pending folder rename (a skip's brackets and a Discogs rename combine).
export function planFolderRename(layout: AlbumLayout, plan: FolderRenamePlan): void {
  pendingFolderRenames.set(layout, { ...pendingFolderRenames.get(layout), ...plan });
}

// After a skip: lets the user note what the album is in the folder name, e.g. a bootleg
// Discogs doesn't list: "Artist/1978 Live in Paris [bootleg]". Starts from the folder's
// brackets; Enter leaves them. Returns the new bracket part, or undefined for no change.
// In a disc set whose first other disc has other brackets, offers those instead (askSetAux).
export async function askSkipAux(layout: AlbumLayout): Promise<string | undefined> {
  const other = (await siblingDiscs(layout))[0];
  if (other) {
    const fromSet = await askSetAux(layout, other);
    if (fromSet !== 'same') return fromSet;
  }
  const current = auxPartOf(pendingFolderRenames.get(layout)?.aux ?? layout.albumFolder);
  console.log(chalk.dim('  Add to the folder name (e.g. bootleg)? Edit the brackets; Enter leaves them.'));
  const aux = customAux(await ask('    Brackets: ', current));
  if (aux === current) return undefined;
  console.log(chalk.dim(`  → folder becomes "${withAuxPart(layout.albumFolder, aux)}" after this album's other fixes`));
  return aux;
}

// A disc folder whose brackets differ from another disc's of its set ("[FLAC]" vs
// "[FLAC] [bootleg]"): keep its own, take the other disc's, or type new ones. Returns the
// new bracket part, undefined for no change, or 'same' when there is nothing to choose.
export async function askSetAux(layout: AlbumLayout, other: SiblingDisc): Promise<string | undefined | 'same'> {
  const current = auxPartOf(pendingFolderRenames.get(layout)?.aux ?? layout.albumFolder);
  let theirs = auxPartOf(path.basename(other.albumPath));
  // The old-year bracket the other disc got is added to this one too, when its year changes.
  const oldYear = setOldYear(layout);
  if (oldYear?.mode === 'replace') return 'same';
  if (oldYear?.mode === 'append') {
    const text = oldYear.text.toLowerCase();
    theirs = auxPartOf(theirs.replace(/\[[^\]]*\]/g, (b) => (b.slice(1, -1).trim().toLowerCase() === text ? '' : b)));
  }
  if (theirs.toLowerCase() === current.toLowerCase()) return 'same';

  const disc = `Disc ${other.disc}`;
  const show = (aux: string) => withAuxPart(layout.albumFolder, aux);
  console.log(`\n  Brackets differ from ${disc}'s:`);
  console.log(`    [Enter] keep         → ${show(current)}`);
  console.log(`    d  as ${disc.padEnd(15)}→ ${show(theirs)}`);
  console.log(`    c  type new`);
  console.log(`    o  start album over`);
  const choice = (await ask('  Brackets [Enter/d/c/o]: ')).trim().toLowerCase();
  const aux = choice === 'd' ? theirs : choice === 'c' ? customAux(await ask('    Brackets: ', current)) : current;
  if (aux === current) return undefined;
  console.log(chalk.dim(`  → folder becomes "${show(aux)}" after this album's other fixes`));
  return aux;
}

// ── old year as an aux bracket ────────────────────────────────────────────────

// What the rename summary decided: brackets for the new name, or 'keep' the folder name.
export type SummaryAnswer = { oldYear?: OldYearAnswer } | 'keep';
// The answers about the folder name vs Discogs, one per album set for the whole run, so all
// discs of a set get the same title, year and bracket.
interface NameAnswers {
  title?: boolean;
  year?: boolean;
  summary?: SummaryAnswer;
}
const nameAnswers = new Map<string, NameAnswers>();
const answersOf = (layout: AlbumLayout): NameAnswers => {
  const key = albumSetKey(layout.artistName, layout.albumFolder);
  let a = nameAnswers.get(key);
  if (!a) nameAnswers.set(key, (a = {}));
  return a;
};
// The old-year bracket the set got, if any.
const setOldYear = (layout: AlbumLayout): OldYearAnswer | undefined => {
  const summary = nameAnswers.get(albumSetKey(layout.artistName, layout.albumFolder))?.summary;
  return summary === 'keep' ? undefined : summary?.oldYear;
};
// True when the year was asked about for this album's set this run (YEAR_NOT_ORIGINAL is then
// answered: the rescan before the pending rename would raise it again).
export const yearAnswered = (layout: AlbumLayout): boolean =>
  nameAnswers.get(albumSetKey(layout.artistName, layout.albumFolder))?.year !== undefined;
// The artist name chosen for an album set (its disc folders): asked once.
const artistAnswers = new Map<string, string>();

// Starts a run (and each test) without answers from an earlier one.
export function resetRepairSession(): void {
  nameAnswers.clear();
  artistAnswers.clear();
}

// All credits are offered while they fit a folder name: 255 bytes (ext4, a Synology share),
// the folder's brackets included. Any number of names ("Jan Garbarek, Bobo Stenson, …").
const MAX_FOLDER_NAME_BYTES = 255;

function fitsFolderName(name: string): boolean {
  return Buffer.byteLength(sanitizeFilename(name), 'utf8') <= MAX_FOLDER_NAME_BYTES;
}

// One artist name for the album's folder, its ARTIST/ALBUMARTIST tags and info.txt's
// header. Asked when the folder, Discogs' first credited artist and the tags don't all
// agree: Enter takes every credited artist (when there are several and they fit a folder
// name), else Discogs' first (d); k the folder's, t a name typed in.
// Names that differ only in punctuation or a leading article ("Don Rendell - Ian Carr Quintet"
// for Discogs' "The Don Rendell / Ian Carr Quintet") agree: the folder's name is kept.
// Returns the name without the folder's own brackets ("Dionysos" for "Dionysos [Canada]");
// the folder and the tags add them back.
export async function chooseArtist(
  layout: AlbumLayout,
  tracks: AlbumAudit['tracks'],
  release: Pick<import('../discogs.js').ReleaseInfo, 'artists' | 'artistCredit'>,
): Promise<string> {
  const { name: folder, brackets } = splitArtistBrackets(layout.artistName);
  const discogs = release.artists?.[0];
  // The tags carry the folder's brackets ("Dionysos [Canada]"): compared without them.
  // With artist.sortArticles on they hold "Beatles, The": compared as "The Beatles".
  const fullTag = commonAlbumArtist(tracks);
  const bare = brackets && fullTag?.endsWith(brackets) ? fullTag.slice(0, -brackets.length).trim() : fullTag;
  const tagged = bare && unsortArtist(bare);
  if (!discogs) return folder;
  const names = [folder, discogs, ...(tagged ? [tagged] : [])];
  if (new Set(names.map((n) => normName(withoutArticle(n)))).size === 1) return folder;

  const key = albumSetKey(layout.artistName, layout.albumFolder);
  const kept = artistAnswers.get(key);
  if (kept !== undefined) {
    console.log(chalk.dim(`  Artist: "${kept}" (as for the other disc of this set)`));
    return kept;
  }

  const fullCredit = release.artistCredit;
  const credit = fullCredit && fitsFolderName(`${fullCredit}${brackets}`) ? fullCredit : undefined;
  console.log(chalk.yellow('\n  Artist names differ:'));
  console.log(`    Discogs : "${discogs}"${fullCredit ? chalk.dim(`  (credits: "${fullCredit}")`) : ''}`);
  console.log(`    folder  : "${layout.artistName}"`);
  if (tagged && normName(tagged) !== normName(folder) && normName(tagged) !== normName(discogs))
    console.log(`    tags    : "${fullTag}"`);
  console.log(chalk.dim('  One name for the artist folder, the ARTIST/ALBUMARTIST tags and info.txt:'));
  // Several credited artists that make a folder name: all credits are the default (Enter,
  // --auto), Discogs' first artist [d].
  if (credit) {
    console.log(`    [Enter] all credits: "${credit}${brackets}"`);
    console.log(`    [d]     Discogs' first artist: "${discogs}${brackets}"`);
  } else {
    console.log(`    [Enter] Discogs: "${discogs}${brackets}"`);
    if (fullCredit) console.log(chalk.dim(`    (all credits: too long for a folder name)`));
  }
  console.log(`    [k]     keep the folder's: "${layout.artistName}"`);
  console.log(`    [t]     type a name`);
  console.log(`    [o]     start album over`);
  let chosen: string | undefined;
  while (chosen === undefined) {
    const answer = (await ask(`  Artist [Enter${credit ? '/d' : ''}/k/t/o]: `, undefined, '')).toLowerCase();
    if (answer === '') chosen = credit ?? discogs;
    else if (answer === 'd' && credit) chosen = discogs;
    else if (answer === 'k') chosen = folder;
    else if (answer === 'a' && credit)
      chosen = credit; // the old key for all credits
    else if (answer === 't') chosen = (await ask('    Artist: ', discogs)).trim() || undefined;
    else console.log(chalk.dim('  Invalid choice.'));
  }
  artistAnswers.set(key, chosen);
  return chosen;
}

const yesNo = async (q: string) => (await ask(chalk.yellow(q), undefined, 'y')).trim().toLowerCase() !== 'n';

// "Discogs album name differs …" [Y/n]; one answer per set.
async function askTitleChange(layout: AlbumLayout, localTitle: string, newTitle: string): Promise<boolean> {
  const a = answersOf(layout);
  if (a.title !== undefined) {
    console.log(chalk.dim(`  Title: ${a.title ? `"${newTitle}"` : 'kept'} (as for the other disc of this set)`));
    return a.title;
  }
  a.title = await yesNo(`\n  Discogs album name differs from local folder: "${localTitle}" → "${newTitle}" [Y/n] `);
  return a.title;
}

// Where Discogs' year came from (ReleaseInfo / OriginalYear).
export interface YearOrigin {
  yearSource?: YearSource;
  masterId?: number;
  releaseId?: string;
  releaseYear?: string;
}

// The master has no year of its own: the year is its earliest version's, or the release's.
const masterWithoutYear = (from?: YearOrigin) =>
  !!from?.masterId && (from.yearSource === 'versions' || from.yearSource === 'release');

// "Discogs year differs …" [Y/n]: the original (master) year. A master without a year asks
// [k] keep (Enter, --auto) / [d] Discogs' year instead. Tags and folder follow the answer;
// one answer per set.
export async function askYearChange(
  layout: AlbumLayout,
  oldYear: string,
  newYear: string,
  from?: YearOrigin,
): Promise<boolean> {
  const a = answersOf(layout);
  if (a.year !== undefined) {
    console.log(chalk.dim(`  Year: ${a.year ? newYear : `${oldYear} kept`} (as for the other disc of this set)`));
    return a.year;
  }
  if (!masterWithoutYear(from)) {
    a.year = await yesNo(
      `\n  Discogs year differs from local folder: ${oldYear} → ${newYear} (original release) [Y/n] `,
    );
    return a.year;
  }
  console.log(chalk.yellow(`\n  Discogs year differs from local folder, and master m${from!.masterId} has no year.`));
  const known = [
    from!.yearSource === 'versions' ? `Earliest version: ${newYear}` : undefined,
    from!.releaseId && from!.releaseYear ? `release ${from!.releaseId}: ${from!.releaseYear}` : undefined,
  ].filter(Boolean);
  if (known.length > 0) console.log(`    ${known.length > 1 ? `${known[0]} (${known[1]})` : known[0]}`);
  console.log(`    [k] keep the folder's year ${oldYear} (Enter)   [d] use Discogs' ${newYear}`);
  let answer: string | undefined;
  while (answer === undefined) {
    const said = (await ask(chalk.yellow('  Year [k/d]: '), undefined, 'k')).trim().toLowerCase();
    if (said === '' || said === 'k' || said === 'd') answer = said || 'k';
    else console.log(chalk.dim('  Invalid choice.'));
  }
  a.year = answer === 'd';
  return a.year;
}

/**
 * The folder name the title and year answers lead to (`target`), with the brackets to choose:
 * when the year changes (`oldYear`), l/r keep the old one as a bracket; c edits the brackets;
 * n keeps the folder name. One answer per set (each disc applies it to its own name).
 */
export async function askRenameSummary(layout: AlbumLayout, target: string, oldYear?: string): Promise<SummaryAnswer> {
  const a = answersOf(layout);
  if (a.summary !== undefined) {
    const said = a.summary === 'keep' ? 'kept' : `→ ${applyOldYear(target, a.summary.oldYear)}`;
    console.log(chalk.dim(`  Folder name ${said} (as for the other disc of this set)`));
    return a.summary;
  }
  const current = layout.albumFolder;
  const changed = target !== current;
  const brackets = auxPartOf(target);
  const preview = (choice: string) => applyOldYear(target, oldYear ? oldYearBracket(choice, oldYear) : undefined);
  console.log(
    changed ? '\n  Folder name differs from Discogs. Rename to:' : '\n  Folder name: keep it, or edit its brackets:',
  );
  const row = (key: string, what: string, to: string) => console.log(`    ${`${key} ${what}`.padEnd(22)}→ ${to}`);
  row('[Enter]', changed ? 'no bracket' : 'keep', preview(''));
  if (oldYear) {
    row('l', ' live', preview('l'));
    row('r', ' recorded', preview('r'));
  }
  row('c', ' custom bracket', `edit ${brackets ? `"${brackets}"` : 'a new bracket'}`);
  if (changed) row('n', ' keep', current);
  console.log(`    o  start album over`);
  const keys = ['Enter', ...(oldYear ? ['l', 'r'] : []), 'c', ...(changed ? ['n'] : []), 'o'].join('/');
  const choice = (await ask(`  Rename [${keys}]: `, undefined, '')).trim().toLowerCase();
  const answer: SummaryAnswer =
    choice === 'n' && changed
      ? 'keep'
      : choice === 'c'
        ? {
            oldYear: {
              mode: 'replace',
              aux: customAux(await ask('    Brackets: ', brackets || (oldYear ? `[${oldYear}]` : ''))),
            },
          }
        : oldYear && (choice === 'l' || choice === 'r')
          ? { oldYear: oldYearBracket(choice, oldYear) }
          : changed
            ? {}
            : 'keep';
  a.summary = answer;
  return answer;
}

// A year the user kept against Discogs, noted in info.txt's Changeset: the year check
// (checkOriginalYear()) leaves that year alone from then on.
export const noteYearKept = (layout: AlbumLayout, kept: string, original: string) =>
  noteChange(layout, `year kept: ${kept} (original ${original})`);

// A letter folder the user kept the album under, noted in info.txt's Changeset: the letter
// check (checkFolderFormat()) leaves the album there from then on.
export const noteLetterKept = (layout: AlbumLayout, kept: string, expected: string) =>
  noteChange(layout, `letter kept: ${kept} (expected ${expected})`);

// Renames the album folder and notes it in info.txt's changeset. A folder of that name
// there already: asks (renameResolvingClash()), which may add a bracket or set one aside.
export async function renameAlbumFolder(layout: AlbumLayout, newName: string): Promise<void> {
  if (newName === layout.albumFolder) return;
  const oldName = layout.albumFolder;
  const newPath = await renameResolvingClash(
    layout,
    layout.albumPath,
    path.join(path.dirname(layout.albumPath), newName),
  );
  layout.albumPath = newPath;
  layout.albumFolder = path.basename(newPath);
  console.log(chalk.green(`  ✓ Renamed to ${layout.albumFolder}`));
  await noteChange(layout, `folder name was changed from "${oldName}" to "${layout.albumFolder}"`);
}

export async function noteChange(layout: AlbumLayout, change: string): Promise<void> {
  try {
    await appendChangeset(layout.albumPath, change);
  } catch {
    // Non-fatal: the rename itself is done
  }
}

// Folder renames the user said yes to, per album, waiting to run last (see repairAlbum).
// Renaming mid-album would leave later fixes pointing at the old path.
export const pendingFolderRenames = new WeakMap<AlbumLayout, FolderRenamePlan>();

// What the title and year questions decided, asked before the tags are written: the tags
// get `year` (the master's), else `keptYear` (the folder's, the user said no).
export interface NameChanges {
  asked: boolean; // the title or the year differed
  album?: string;
  year?: string;
  keptYear?: string;
}

// Compares the release's title and (original) year with the album folder's and asks about
// each, Q1 title then Q2 year. Nothing renames yet: planNameChanges() asks the summary.
export async function askNameChanges(
  layout: AlbumLayout,
  meta: ReturnType<typeof albumMetaFromLayout>,
  release: Pick<
    import('../discogs.js').ReleaseInfo,
    'title' | 'year' | 'yearSource' | 'masterId' | 'releaseId' | 'releaseYear'
  >,
): Promise<NameChanges> {
  // The folder gets the title as a folder name holds it ("Pirates Of The Caribbean - The Curse
  // Of The Black Pearl"); the ALBUM tag keeps Discogs' spelling.
  const discogsAlbum = release.title && sanitizeTitle(release.title);
  // The folder's title with its parentheses ("Transformation (The Speed of Love)"): only
  // the year, the disc part and the brackets are left out. Case and punctuation don't count.
  const localTitle = folderTitle(layout.albumFolder);
  const albumMismatch =
    discogsAlbum && normName(discogsAlbum) !== normName(localTitle) && normName(discogsAlbum) !== normName(meta.album);
  // Only correct an existing year prefix; a missing one is MISSING_YEAR_PREFIX's job.
  const localYear = folderYear(layout.albumFolder);
  const yearMismatch = localYear && release.year && localYear !== release.year;
  if (!albumMismatch && !yearMismatch) return { asked: false };
  const title = albumMismatch && (await askTitleChange(layout, localTitle, discogsAlbum));
  const year = yearMismatch ? await askYearChange(layout, localYear, release.year!, release) : undefined;
  return {
    asked: true,
    ...(title ? { album: discogsAlbum } : {}),
    ...(year ? { year: release.year } : {}),
    ...(year === false ? { keptYear: localYear } : {}),
  };
}

// After Discogs tagging: the artist folder follows the chosen artist unasked (or folder and
// tags would differ); the album folder name from the answers goes through the summary.
// Returns the plan, or undefined if nothing to do.
export async function planNameChanges(
  layout: AlbumLayout,
  changes: NameChanges,
  // The artist chosen for folder and tags (chooseArtist()).
  artist: string,
  originalYear?: string,
): Promise<FolderRenamePlan | undefined> {
  // The artist folder's own brackets ("Dionysos [Canada]") tell same-named artists apart:
  // they are kept, and not compared (Discogs' "Dionysos (3)" comes without its number).
  const { brackets: artistBrackets } = splitArtistBrackets(layout.artistName);
  const newArtist = `${sanitizeFilename(artist)}${artistBrackets}`;
  // As ARTIST_FOLDER_MISMATCH compares (checks/artist.ts): punctuation counts, so "Kaada, Mike
  // Patton" chosen for folder "Kaada & Mike Patton" renames it, and folder and tags agree; the
  // folder-safe name is compared ("A / B" is folder "A - B" already: no rename).
  const artistMismatch = !sameName(newArtist, layout.artistName);
  const artistPlan = artistMismatch ? { artist: newArtist } : {};
  if (artistMismatch) console.log(chalk.dim(`  Artist folder: "${layout.artistName}"  →  "${newArtist}" (as chosen)`));
  if (!changes.asked) return artistMismatch ? artistPlan : undefined;

  const names = { ...(changes.album ? { album: changes.album } : {}), ...(changes.year ? { year: changes.year } : {}) };
  const target = names.album || names.year ? plannedAlbumFolder(layout.albumFolder, names) : layout.albumFolder;
  const oldYear = changes.year ? folderYear(layout.albumFolder) : undefined;
  const summary = await askRenameSummary(layout, target, oldYear);
  if (summary === 'keep' || (!names.album && !names.year && !summary.oldYear)) {
    console.log(chalk.dim('  Folder name kept.'));
    // The tags have the original year, the folder keeps its own: noted, so it isn't asked again.
    if (changes.year && oldYear && originalYear) await noteYearKept(layout, oldYear, originalYear);
    return artistMismatch ? artistPlan : undefined;
  }
  return { ...artistPlan, ...names, ...(summary.oldYear ? { oldYear: summary.oldYear } : {}) };
}

// The album folder name a plan leads to: disc part first, then the brackets it had,
// then the old-year bracket.
function plannedAlbumFolder(original: string, plan: FolderRenamePlan): string {
  const folder = plan.aux !== undefined ? withAuxPart(original, plan.aux) : original;
  if (!plan.album && !plan.year) return applyOldYear(folder, plan.oldYear);
  const yearPrefix = plan.year ? `${plan.year} ` : (folder.match(/^(\d{4}\s+)/)?.[1] ?? '');
  const discPart = folder.match(/(\s*\([Dd]isc[^)]+\))/)?.[0] ?? '';
  const auxPart = (folder.match(/\s*\[[^\]]+\]/g) ?? []).join('');
  const renamed = plan.album
    ? `${yearPrefix}${plan.album}${discPart}${auxPart}`.trim()
    : withFolderYear(folder, plan.year!);
  return applyOldYear(renamed, plan.oldYear);
}

// Returns the album's folder after the rename ("Artist/YYYY Title [live 1978]"), for the log.
export async function applyFolderRename(layout: AlbumLayout, plan: FolderRenamePlan): Promise<string> {
  // Rename album folder first (artist rename changes its parent path).
  await renameAlbumFolder(layout, plannedAlbumFolder(layout.albumFolder, plan));

  if (plan.artist && plan.artist !== layout.artistName) await moveToArtist(layout, plan.artist);
  return `${layout.artistName}/${layout.albumFolder}`;
}

// Moves the album to another artist folder (see moveAlbumToArtist): only this album moves;
// the old artist folder goes when it has no albums left. With `letter`, the artist folder is
// under that letter folder ("T/The Beatles" → "B/The Beatles"), and names show the letter.
export async function moveToArtist(layout: AlbumLayout, newArtist: string, letter?: string): Promise<void> {
  const artistsDir = letter ? path.join(path.dirname(path.dirname(path.dirname(layout.albumPath))), letter) : undefined;
  const oldArtist = letter ? `${layout.letterDir}/${layout.artistName}` : layout.artistName;
  if (artistsDir) await fs.mkdir(artistsDir, { recursive: true });
  // An album of this name in the artist folder already: asked (moveResolvingClash()).
  const move = await moveResolvingClash(
    layout,
    () => moveAlbumToArtist(layout.albumPath, newArtist, artistsDir),
    (name) => renameAlbumFolder(layout, name),
  );
  layout.artistName = path.basename(move.artistDir);
  layout.albumPath = move.albumPath;
  if (letter) layout.letterDir = letter;
  newArtist = letter ? `${letter}/${layout.artistName}` : layout.artistName;
  if (move.oldArtistDir === 'renamed') {
    console.log(chalk.green(`  ✓ Renamed artist folder to ${newArtist}`));
    await noteChange(layout, `artist folder was changed from "${oldArtist}" to "${newArtist}"`);
    return;
  }
  console.log(chalk.green(`  ✓ Moved to ${newArtist}/${layout.albumFolder}`));
  if (move.oldArtistDir === 'kept' && move.albumsLeft.length > 0) {
    const n = move.albumsLeft.length;
    console.log(chalk.dim(`  ${oldArtist}/ still has ${n} album${n !== 1 ? 's' : ''}: kept`));
  }
  if (move.filesMoved.length > 0) console.log(chalk.dim(`  Moved ${move.filesMoved.join(', ')} to ${newArtist}/`));
  if (move.filesKept.length > 0) {
    console.log(chalk.yellow(`  ${oldArtist}/ kept: ${newArtist}/ already has ${move.filesKept.join(', ')}`));
  }
  if (move.oldArtistDir === 'removed') console.log(chalk.dim(`  Removed the empty folder ${oldArtist}/`));
  await noteChange(layout, `album was moved from artist folder "${oldArtist}" to "${newArtist}"`);
}
