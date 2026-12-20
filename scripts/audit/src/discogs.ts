import fs from 'node:fs/promises';
import path from 'node:path';

import {
  cleanArtistName,
  cleanTitleArtists,
  cleanTracklistArtists,
  type DiscogsRawTrack,
  fitTracklist,
  flattenTracklist,
  joinArtistCredit,
} from '@hansogj/discogs-item-lookup/format';

import { DIGITAL_FORMATS, getCollection, ownedReleasesOf } from './collection.js';
import { type CoverSource, imageHash } from './cover.js';
import { discOfFolder, sliceForDisc } from './disc-split.js';
import { userHome } from './env.js';
import { CLEAR_LINE } from './progress.js';
import { RateLimiter } from './rate-limit.js';
import { scoreTracklist } from './similarity.js';
import type { DiscogsSearchResult, OriginalYear, YearSource } from './types.js';

const API = 'https://api.discogs.com';
const UA = 'MusicLibraryAudit/1.0 +https://github.com/hansogj/music-utils';

// Every request waits for a slot in the shared rate limit (see rate-limit.ts), so the scan
// doesn't run into 429s. A 429 that still happens (the same token in use elsewhere) pauses
// all requests with a growing pause; enough attempts to outlast a full 60s window. A 500
// (Discogs under load) is retried a few times with backoff.
// Messages start by erasing a live progress line, so they don't run into it.
const logLine = (m: string) => process.stderr.write(`${process.stderr.isTTY ? CLEAR_LINE : ''}  ${m}\n`);
export const discogsLimiter = new RateLimiter({ log: logLine });

const MAX_429 = 8; // pauses of 5+10+20+40+60+60+60s: well past a full window
const MAX_500 = 3;

async function discogsGet(url: string, headers: Record<string, string>): Promise<Response> {
  for (let attempt = 0, errors = 0; ;) {
    await discogsLimiter.acquire();
    const res = await fetch(url, { headers });
    discogsLimiter.observe(res.headers);
    if (res.ok) {
      discogsLimiter.succeeded();
      return res;
    }
    if (res.status === 429 && ++attempt < MAX_429) {
      const retryAfter = parseInt(res.headers.get('Retry-After') ?? '', 10);
      discogsLimiter.rateLimited(Number.isNaN(retryAfter) ? undefined : retryAfter);
      continue;
    }
    if (res.status === 500 && ++errors < MAX_500) {
      const waitMs = 2 ** errors * 1500;
      logLine(`Discogs 500 — retrying in ${Math.round(waitMs / 1000)}s…`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(`Discogs ${res.status}: ${res.statusText}`);
  }
}

function authHeaders(token: string): Record<string, string> {
  return { 'User-Agent': UA, Authorization: `Discogs token=${token}` };
}

export interface DiscogsRef {
  type: 'release' | 'master';
  id: string;
}

// Accepts 4565937, r4565937, [r4565937], m1439, [m1439] and discogs.com release/master URLs.
// Bare numbers are release IDs. Mirrors parseDiscogsId in @hansogj/discogs-item-lookup.
export function parseDiscogsRef(input: string): DiscogsRef | undefined {
  const s = input.trim();
  const url = s.match(/discogs\.com\/(?:[^/]+\/)*(release|master)\/(\d+)/i);
  if (url) return { type: url[1].toLowerCase() as DiscogsRef['type'], id: url[2] };
  const ref = s.match(/^\[?\s*([rm]?)(\d+)\s*\]?$/i);
  if (ref) return { type: ref[1].toLowerCase() === 'm' ? 'master' : 'release', id: ref[2] };
  return undefined;
}

export interface MasterInfo {
  id: number;
  title?: string;
  year?: string; // undefined when Discogs reports 0 (unknown)
  mainRelease?: number;
  cover?: CoverImage;
  tracklist?: RawTrack[]; // the main release's
}

interface RawImage {
  type?: string;
  uri?: string;
  uri150?: string;
}

/** A Discogs image: `uri` is up to 600px, `uri150` a 150px thumbnail. */
export interface CoverImage {
  uri: string;
  uri150: string;
}

// The primary image (the front cover), else the first.
function primaryImage(images?: RawImage[]): CoverImage | undefined {
  const img = images?.find((i) => i.type === 'primary') ?? images?.[0];
  return img?.uri ? { uri: img.uri, uri150: img.uri150 || img.uri } : undefined;
}

// Masters are shared by every pressing and disc of an album — cache per session.
const masterCache = new Map<number, Promise<MasterInfo>>();

export function fetchMaster(masterId: number, token: string): Promise<MasterInfo> {
  let cached = masterCache.get(masterId);
  if (!cached) {
    cached = discogsGet(`${API}/masters/${masterId}`, authHeaders(token))
      .then(
        (res) =>
          res.json() as Promise<{
            title?: string;
            year?: number;
            main_release?: number;
            images?: RawImage[];
            tracklist?: RawTrack[];
            artists?: Array<{ name: string }>;
          }>,
      )
      .then(withCleanTitles)
      .then((data) => ({
        id: masterId,
        title: data.title?.trim() || undefined,
        year: data.year ? String(data.year) : undefined,
        mainRelease: data.main_release,
        cover: primaryImage(data.images),
        ...(data.tracklist ? { tracklist: data.tracklist } : {}),
      }));
    cached.catch(() => masterCache.delete(masterId)); // don't cache failures
    masterCache.set(masterId, cached);
  }
  return cached;
}

// A master without a year of its own (Discogs leaves some at 0): the year of its earliest
// version instead. Cached per session; a failed request counts as no year.
const earliestVersionCache = new Map<number, Promise<string | undefined>>();

export function fetchEarliestVersionYear(masterId: number, token: string): Promise<string | undefined> {
  let cached = earliestVersionCache.get(masterId);
  if (!cached) {
    cached = discogsGet(
      `${API}/masters/${masterId}/versions?sort=released&sort_order=asc&per_page=10`,
      authHeaders(token),
    )
      .then((res) => res.json() as Promise<{ versions?: Array<{ released?: string | number }> }>)
      .then(({ versions }) => {
        const years = (versions ?? [])
          .map((v) => String(v.released ?? '').match(/^\d{4}/)?.[0])
          .filter((y): y is string => !!y && y !== '0000');
        return years.length > 0 ? years.reduce((a, b) => (b < a ? b : a)) : undefined;
      })
      .catch(() => undefined);
    earliestVersionCache.set(masterId, cached);
  }
  return cached;
}

// Resolves a parsed reference to a release ID; a master resolves to its main release.
export async function resolveReleaseId(ref: DiscogsRef, token: string): Promise<string> {
  if (ref.type === 'release') return ref.id;
  const master = await fetchMaster(Number(ref.id), token);
  if (!master.mainRelease) throw new Error(`Master ${ref.id} has no main release`);
  return String(master.mainRelease);
}

export interface MasterVersionWanted {
  disc: number;
  noOfDiscs: number;
  localCount: number;
}

// For a "(Disc n∕m)" folder a master's main release is often the original vinyl, whose
// sides don't map onto CDs. Prefer a CD version with as many discs as there are folders
// (and, best, as many tracks on this disc as the folder has); else the main release.
export async function pickMasterVersion(
  masterId: string,
  token: string,
  want: MasterVersionWanted,
  maxChecks = 5,
): Promise<{ releaseId: string; why: string }> {
  const main = async () => ({
    releaseId: await resolveReleaseId({ type: 'master', id: masterId }, token),
    why: 'main release',
  });
  let ids: number[];
  try {
    const res = await discogsGet(`${API}/masters/${masterId}/versions?format=CD&per_page=25`, authHeaders(token));
    const data = (await res.json()) as { versions?: Array<{ id: number }> };
    ids = (data.versions ?? []).map((v) => v.id);
  } catch {
    return main();
  }

  let sameDiscs: { releaseId: string; why: string } | undefined;
  for (const id of ids.slice(0, maxChecks)) {
    let numbered: NumberedTrack[];
    try {
      const { rawTracklist, tracklist } = await fetchRelease(String(id), token);
      numbered = numberTracklist(
        fitTracklist(
          rawTracklist ?? tracklist,
          (t) => numberTracklist(t).filter((n) => n.disc === want.disc).length === want.localCount,
        ),
      );
    } catch {
      continue;
    }
    if (new Set(numbered.map((t) => t.disc)).size !== want.noOfDiscs) continue;
    const onDisc = numbered.filter((t) => t.disc === want.disc).length;
    const why = `${want.noOfDiscs}×CD, disc ${want.disc}: ${onDisc} tracks`;
    if (onDisc === want.localCount) return { releaseId: String(id), why };
    sameDiscs ??= { releaseId: String(id), why };
  }
  return sameDiscs ?? main();
}

interface RawResult {
  id: number;
  title: string;
  year?: string;
  master_id?: number;
  genre?: string[];
  style?: string[];
  format?: string[];
}

interface SearchResponse {
  results?: RawResult[];
}

type RawTrack = DiscogsRawTrack;

export interface NumberedTrack {
  disc: number;
  no: number;
  title: string;
  position: string;
}

const NUMERIC_POSITION = /^(?:(\d+)[-./:])?(\d+)$/;
const DISC_PREFIX = /^(?:cd|disc|dvd)?\s*(\d+)\s*[-./:]/i;

// Maps Discogs tracks to the disc/track numbers of local files.
// Numeric positions ("3", "1-03", "2.05") are used as given; plain numbers that start
// again at 1 (CD1 / CD2 headings) begin a new disc. Anything else — vinyl sides
// ("A1", "B2"), "CD1-3", blanks — is numbered by listing order, per disc.
export function numberTracklist(tracklist: Array<{ position: string; title: string }>): NumberedTrack[] {
  if (isRangeList(tracklist) || isSubPositionList(tracklist))
    return tracklist.map((t, i) => ({ disc: 1, no: i + 1, title: t.title, position: t.position.trim() }));
  const numeric = tracklist.length > 0 && tracklist.every((t) => NUMERIC_POSITION.test(t.position.trim()));
  const counters = new Map<number, number>();
  let restartDisc = 1;
  let prevNo = 0;
  return tracklist.map((t) => {
    const position = t.position.trim();
    if (numeric) {
      const [, disc, noStr] = position.match(NUMERIC_POSITION)!;
      const no = parseInt(noStr, 10);
      if (disc) return { disc: parseInt(disc, 10), no, title: t.title, position };
      if (no <= prevNo) restartDisc++;
      prevNo = no;
      return { disc: restartDisc, no, title: t.title, position };
    }
    const disc = parseInt(position.match(DISC_PREFIX)?.[1] ?? '1', 10);
    const no = (counters.get(disc) ?? 0) + 1;
    counters.set(disc, no);
    return { disc, no, title: t.title, position };
  });
}

// Positions that are track ranges, not disc-track: "1-7", "8-9", "10-16" (one piece over
// tracks 1–7 of the disc …). Read so when they run on from 1 without a gap or a restart, and
// one at least spans tracks: "1-1", "1-2" is disc 1.
const RANGE_POSITION = /^(\d+)(?:\s*[-–]\s*(\d+))?$/;
function isRangeList(tracklist: Array<{ position: string }>): boolean {
  let next = 1;
  let spans = false;
  for (const t of tracklist) {
    const m = t.position.trim().match(RANGE_POSITION);
    if (!m || parseInt(m[1], 10) !== next) return false;
    const end = m[2] ? parseInt(m[2], 10) : next;
    if (end < next) return false;
    spans ||= end > next;
    next = end + 1;
  }
  return spans;
}

// Plain numbers with dotted parts of one of them: "9", "10.1", "10.2", "10.3" (hidden tracks in
// track 10), not disc 10. Read so when the plain numbers and each dotted group run on from 1;
// a list of only dotted positions ("1.01", "2.01") is disc.track.
const SUB_POSITION = /^(\d+)(?:\.(\d+))?$/;
export function isSubPositionList(tracklist: Array<{ position: string }>): boolean {
  const parts = tracklist.map((t) => t.position.trim().match(SUB_POSITION));
  if (parts.some((m) => !m) || !parts.some((m) => !m![2]) || !parts.some((m) => m![2])) return false;
  // next: the number the next plain track or new dotted group has; part: the last part number.
  let next = 1;
  let part = 0;
  for (const m of parts as RegExpMatchArray[]) {
    const no = parseInt(m[1], 10);
    const sub = m[2] ? parseInt(m[2], 10) : 0;
    if (part > 0 && !(sub && no === next - 1)) part = 0; // the group before has ended
    if (part > 0) {
      if (sub !== part + 1) return false;
      part = sub;
      continue;
    }
    if (no !== next || (sub && sub !== 1)) return false;
    next++;
    part = sub;
  }
  return true;
}

// Whether a reading of the release's suites (see fitTracklist()) gives as many tracks as the
// folder has files; for a "(Disc n∕m)" folder, as many on its disc.
export function fitsFolder(albumFolder: string, localCount: number) {
  const { disc, noOfDiscs } = discOfFolder(albumFolder);
  return (tracks: Array<{ position: string; title: string }>): boolean => {
    const numbered = numberTracklist(tracks);
    return (noOfDiscs <= 1 ? numbered : numbered.filter((t) => t.disc === disc)).length === localCount;
  };
}

function cleanAlbumTitle(folderName: string): string {
  return folderName
    .replace(/^\d{4}\s+/, '') // strip leading year
    .replace(/\s*\([^)]+\)\s*/g, ' ') // strip parentheticals (Disc N/M)
    .replace(/\s*\[[^\]]+\]\s*/g, ' ') // strip aux brackets
    .replace(/\s+/g, ' ')
    .trim();
}

interface RawRelease {
  tracklist?: RawTrack[];
  year?: number | string;
  master_id?: number;
  title?: string;
  artists?: Array<{ name: string; join?: string; id?: number }>;
  genres?: string[];
  styles?: string[];
  country?: string;
  extraartists?: Array<{ name: string; role: string }>;
  images?: RawImage[];
}

// Releases fetched to score search results are usually fetched again when one is picked
// for tagging: keep the most recent ones for the session.
const RELEASE_CACHE_SIZE = 200;
const releaseCache = new Map<string, Promise<RawRelease>>();

/**
 * The title and track titles without the credited artists' Discogs "(n)"
 * ("SBB (3) Pamięć" → "SBB Pamięć"), as the artist names are written.
 */
function withCleanTitles<T extends { title?: string; tracklist?: RawTrack[]; artists?: Array<{ name: string }> }>(
  data: T,
): T {
  const names = (data.artists ?? []).map((a) => a.name);
  return {
    ...data,
    ...(data.title ? { title: cleanTitleArtists(data.title, names) } : {}),
    ...(data.tracklist ? { tracklist: cleanTracklistArtists(data.tracklist, names) } : {}),
  };
}

function getRelease(releaseId: string, token: string): Promise<RawRelease> {
  let cached = releaseCache.get(releaseId);
  if (cached) {
    releaseCache.delete(releaseId); // re-insert: most recently used last
  } else {
    cached = discogsGet(`${API}/releases/${releaseId}`, authHeaders(token))
      .then((res) => res.json() as Promise<RawRelease>)
      .then(withCleanTitles);
    const pending = cached;
    // Don't cache failures.
    pending.catch(() => releaseCache.get(releaseId) === pending && releaseCache.delete(releaseId));
  }
  releaseCache.set(releaseId, cached);
  if (releaseCache.size > RELEASE_CACHE_SIZE) releaseCache.delete(releaseCache.keys().next().value!);
  return cached;
}

// A suite is one track or several as fits the folder's files (Dice's parts, Yes' suites).
async function fetchReleaseTracks(
  releaseId: number,
  token: string,
  fits: (tracks: RawTrack[]) => boolean,
): Promise<NumberedTrack[]> {
  try {
    const data = await getRelease(String(releaseId), token);
    return numberTracklist(fitTracklist(data.tracklist ?? [], fits));
  } catch {
    return [];
  }
}

// How well local track names match a release. For a "(Disc n∕m)" folder only that
// disc's part of the release counts, so disc 2 isn't compared with disc 1's titles.
export function matchScore(localNames: string[], numbered: NumberedTrack[], albumFolder: string): number | undefined {
  if (numbered.length === 0) return undefined;
  const folderDisc = discOfFolder(albumFolder);
  if (folderDisc.noOfDiscs <= 1)
    return scoreTracklist(
      localNames,
      numbered.map((t) => t.title),
    );
  return sliceForDisc(numbered, { ...folderDisc, localNames, localCount: localNames.length }).score;
}

// The library holds digital versions: a CD (CDr, HDCD, SACD), a DVD-Audio or a download
// ("File") is what the files were made from, more likely than an LP (sides, other track
// splits, no bonus tracks). The search lists a DVD-Audio as ["DVD", "DVD-Audio", …]: a plain
// DVD (video) doesn't count.
export const isDigital = (r: Pick<DiscogsSearchResult, 'format'>) =>
  (r.format ?? []).some((f) => DIGITAL_FORMATS.has(f));

// Formats the library's files can't have come from: tape, video, 78s and the like. A search
// hit with one of them is left out of the suggestions, unless it also has a format that
// counts (a box set with a CD and a VHS). Box Set, All Media and unknown formats stay.
export const HIDDEN_FORMATS = new Set([
  'Cassette',
  'Microcassette',
  '8-Track Cartridge',
  '4-Track Cartridge',
  'Reel-To-Reel',
  'Elcaset',
  'DAT',
  'DCC',
  'Minidisc',
  'DVD',
  'DVDr',
  'Blu-ray',
  'Blu-ray-R',
  'Ultra HD Blu-ray',
  'HD DVD',
  'HD DVD-R',
  'Laserdisc',
  'CDV',
  'VHS',
  'Betamax',
  'UMD',
  'Shellac',
  'Acetate',
  'Flexi-disc',
  'Lathe Cut',
]);
export const isHiddenFormat = (r: Pick<DiscogsSearchResult, 'format'>) =>
  (r.format ?? []).some((f) => HIDDEN_FORMATS.has(f)) && !isDigital(r) && !(r.format ?? []).includes('Vinyl');

// Points (of 100) a digital release may match worse and still come first.
const DIGITAL_BONUS = 5;
const rankScore = (r: DiscogsSearchResult) =>
  r.matchScore === undefined ? -1 : Math.round(r.matchScore * 100) + (isDigital(r) ? DIGITAL_BONUS : 0);

// Points (of 100) a release in the user's collection may match worse than the best one
// not in it and still come first: it is most likely the very edition the files came from.
const OWNED_MARGIN = 15;
// Owned releases scored per album at most (each costs a tracklist request).
export const MAX_OWNED = 3;
const percent = (r: DiscogsSearchResult) => Math.round((r.matchScore ?? 0) * 100);

// Releases not in the collection: best match first; within DIGITAL_BONUS points (as shown,
// in %) a digital release goes before vinyl. Without a score: search order, digital first.
function rankOthers(results: DiscogsSearchResult[]): DiscogsSearchResult[] {
  return [...results].sort(
    (a, b) =>
      rankScore(b) - rankScore(a) ||
      Number(isDigital(b)) - Number(isDigital(a)) ||
      (b.matchScore ?? -1) - (a.matchScore ?? -1),
  );
}

// Owned releases (the collection holds digital ones only) go first when they match within
// OWNED_MARGIN points of the best release not owned; then the rest as rankOthers() orders
// them. Owned CD 80% before a not-owned CD 92%, after one at 96%.
export function rankResults(results: DiscogsSearchResult[]): DiscogsSearchResult[] {
  const owned = results.filter((r) => r.owned).sort((a, b) => (b.matchScore ?? -1) - (a.matchScore ?? -1));
  const others = rankOthers(results.filter((r) => !r.owned));
  const ranked: DiscogsSearchResult[] = [];
  while (owned.length > 0 && others.length > 0) {
    const [o, x] = [owned[0], others[0]];
    const ownedFirst =
      x.matchScore === undefined || (o.matchScore !== undefined && percent(o) + OWNED_MARGIN >= percent(x));
    ranked.push((ownedFirst ? owned : others).shift()!);
  }
  return [...ranked, ...owned, ...others];
}

// The results to score: the first `n`, plus the first digital one when none of those is,
// plus the owned ones (MAX_OWNED at most).
export function candidatesToScore(results: DiscogsSearchResult[], n: number): DiscogsSearchResult[] {
  const top = results.slice(0, n);
  const digital = top.some(isDigital) ? undefined : results.slice(n).find(isDigital);
  const owned = results.filter((r) => r.owned).slice(0, MAX_OWNED);
  const picked = new Set([...top, ...(digital ? [digital] : []), ...owned]);
  return results.filter((r) => picked.has(r));
}

// Marks the search hits the user owns (a digital release in the Discogs collection CSV)
// and adds the album's owned releases the search didn't find (by artist and title), up to
// MAX_OWNED owned in all. Without a CSV the results stay as they are.
export function withOwnedReleases(
  results: DiscogsSearchResult[],
  artist: string,
  albumTitle: string,
): DiscogsSearchResult[] {
  const collection = getCollection();
  if (!collection) return results;
  const marked = results.map((r) => (collection.has(r.id) ? { ...r, owned: true } : r));
  const room = Math.max(0, MAX_OWNED - marked.filter((r) => r.owned).length);
  const found = ownedReleasesOf(collection, artist, albumTitle)
    .filter((o) => !marked.some((r) => r.id === o.releaseId))
    .slice(0, room)
    .map((o): DiscogsSearchResult => ({
      id: o.releaseId,
      title: `${o.artist} - ${o.title}`,
      ...(o.year ? { year: o.year } : {}),
      releaseUrl: `https://www.discogs.com/release/${o.releaseId}`,
      format: [o.format],
      owned: true,
    }));
  return [...marked, ...found];
}

// Fetch tracklists for up to `scoreCandidates` results (and a digital one and the owned
// ones, see candidatesToScore()) in parallel, score each against local track names, and
// rank them.
async function scoreAndRank(
  results: DiscogsSearchResult[],
  localNames: string[],
  albumFolder: string,
  token: string,
  scoreCandidates: number,
): Promise<DiscogsSearchResult[]> {
  if (localNames.length === 0 || results.length === 0) return results;

  const toScore = candidatesToScore(results, scoreCandidates);
  const rest = results.filter((r) => !toScore.includes(r));

  const scored = await Promise.all(
    toScore.map(async (r) => {
      const numbered = await fetchReleaseTracks(r.id, token, fitsFolder(albumFolder, localNames.length));
      // An owned release found in the CSV comes without its master: the release (cached
      // by the fetch above) has it, for the original year.
      const masterId =
        r.masterId ?? (r.owned ? (await getRelease(String(r.id), token).catch(() => undefined))?.master_id : undefined);
      return {
        ...r,
        ...(masterId ? { masterId, masterUrl: `https://www.discogs.com/master/${masterId}` } : {}),
        trackCount: numbered.length,
        matchScore: matchScore(localNames, numbered, albumFolder),
      };
    }),
  );

  // Scored results first, unscored after.
  return [...rankResults(scored), ...rankResults(rest)];
}

/**
 * A search hit's "Artist - Title" without the artist's Discogs "(n)", in the title too:
 * "SBB (3) - SBB (3) Pamięć" → "SBB - SBB Pamięć". Any other "(n)" stays.
 */
export function searchTitle(title: string): string {
  const sep = title.indexOf(' - ');
  if (sep < 0) return cleanArtistName(title);
  const artist = title.slice(0, sep);
  return `${cleanArtistName(artist)} - ${cleanTitleArtists(title.slice(sep + 3), [artist])}`;
}

// Hits per search request.
export const SEARCH_LIMIT = 10;

// One release search: artist + title, of one format when given; hidden formats left out.
async function searchReleases(
  artist: string,
  title: string,
  token: string,
  limit: number,
  format?: string,
): Promise<DiscogsSearchResult[]> {
  const url = new URL(`${API}/database/search`);
  url.searchParams.set('type', 'release');
  url.searchParams.set('artist', artist);
  url.searchParams.set('release_title', title);
  if (format) url.searchParams.set('format', format);
  url.searchParams.set('per_page', String(limit));

  const res = await discogsGet(url.toString(), authHeaders(token));
  const data = (await res.json()) as SearchResponse;

  return (data.results ?? [])
    .slice(0, limit)
    .filter((r) => !isHiddenFormat(r))
    .map((r) => ({
      id: r.id,
      title: searchTitle(r.title),
      year: r.year,
      masterId: r.master_id,
      releaseUrl: `https://www.discogs.com/release/${r.id}`,
      masterUrl: r.master_id ? `https://www.discogs.com/master/${r.master_id}` : undefined,
      genre: r.genre,
      style: r.style,
      ...(r.format ? { format: r.format } : {}),
    }));
}

// CDs first: the library's files most likely come from one, and a search of every format
// can bury the CD under vinyl reissues. When no CD hit has a master (or there is no CD hit),
// every format is searched too (File, SACD, vinyl), its hits after the CD ones.
export async function searchDiscogs(
  artist: string,
  albumFolder: string,
  token: string,
  localTrackNames: string[] = [],
  limit = SEARCH_LIMIT,
  scoreCandidates = 3,
): Promise<DiscogsSearchResult[]> {
  const title = cleanAlbumTitle(albumFolder);

  const cd = await searchReleases(artist, title, token, limit, 'CD');
  const results = cd.some((r) => r.masterId)
    ? cd
    : [...cd, ...(await searchReleases(artist, title, token, limit)).filter((r) => !cd.some((c) => c.id === r.id))];
  const candidates = withOwnedReleases(results, artist, title);

  const ranked =
    localTrackNames.length > 0
      ? await scoreAndRank(candidates, localTrackNames, albumFolder, token, scoreCandidates)
      : rankResults(candidates);
  return withOriginalYears(ranked, token, scoreCandidates);
}

// Adds the master (original) year to the top candidates. Pressings of one album share
// a master, so this is usually a single extra request.
async function withOriginalYears(
  results: DiscogsSearchResult[],
  token: string,
  candidates: number,
): Promise<DiscogsSearchResult[]> {
  const masterIds = [...new Set(results.slice(0, candidates).flatMap((r) => (r.masterId ? [r.masterId] : [])))];
  const years = new Map<number, string | undefined>();
  await Promise.all(
    masterIds.map(async (id) => {
      try {
        years.set(id, (await fetchMaster(id, token)).year);
      } catch {
        // Non-fatal — fall back to the release year
      }
    }),
  );
  return results.map((r) => ({ ...r, originalYear: (r.masterId && years.get(r.masterId)) || r.year }));
}

export interface ReleaseInfo {
  releaseId: string;
  // Suites as Discogs numbers their parts (flattenTracklist()); fitTracklist(rawTracklist, …)
  // for the reading that fits the files (without it, `tracklist` as it is).
  tracklist: RawTrack[];
  rawTracklist?: RawTrack[];
  year?: string; // original year: the master's, else its earliest version's, else the release's own
  yearSource?: YearSource; // where `year` came from
  releaseYear?: string; // year of this specific pressing/reissue
  masterId?: number;
  title?: string; // album title: the master's, falling back to the release's own
  releaseTitle?: string;
  artists?: string[];
  // Every credited artist joined as Discogs shows them, "/" as "," ("Patrick Woodroffe,
  // Dave Greenslade"); only when more than one is credited.
  artistCredit?: string;
  artistId?: number; // the first credited artist's Discogs ID
  genres?: string[];
  styles?: string[];
  country?: string;
  extraartists?: Array<{ name: string; role: string }>;
}

// Fetch full release metadata (tracklist, year, title, artists, genres) for use in repair.ts.
// The returned `year` is the master's (original) year, so a 1989 reissue of a 1970 album
// is tagged 1970; `releaseYear` keeps the reissue year.
export async function fetchRelease(releaseId: string, token: string): Promise<ReleaseInfo> {
  const data = await getRelease(releaseId, token);
  const releaseYear = data.year && String(data.year) !== '0' ? String(data.year) : undefined;
  const master = data.master_id ? await fetchMaster(data.master_id, token) : undefined;
  // A master without a year: its earliest version's, never a reissue's own year unasked.
  const earliest = data.master_id && !master?.year ? await fetchEarliestVersionYear(data.master_id, token) : undefined;
  const year = master?.year ?? earliest ?? releaseYear;
  const yearSource: YearSource | undefined = master?.year
    ? 'master'
    : earliest
      ? 'versions'
      : releaseYear
        ? 'release'
        : undefined;
  return {
    releaseId,
    tracklist: flattenTracklist(data.tracklist ?? []),
    rawTracklist: data.tracklist ?? [],
    year,
    ...(yearSource ? { yearSource } : {}),
    releaseYear,
    ...(data.master_id ? { masterId: data.master_id } : {}),
    // The master's title is cleaned with the master's artists; the release's as well, in case
    // they differ.
    title: master?.title
      ? cleanTitleArtists(
          master.title,
          (data.artists ?? []).map((a) => a.name),
        )
      : data.title,
    releaseTitle: data.title,
    // Strip Discogs disambiguation suffixes like " (2)" from artist names.
    artists: data.artists?.map((a) => cleanArtistName(a.name)),
    ...(data.artists && data.artists.length > 1 ? { artistCredit: joinArtistCredit(data.artists) } : {}),
    ...(data.artists?.[0]?.id ? { artistId: data.artists[0].id } : {}),
    genres: data.genres,
    styles: data.styles,
    country: data.country,
    extraartists: data.extraartists?.map((a) => ({ name: cleanArtistName(a.name), role: a.role })),
  };
}

// ── original-year cache ───────────────────────────────────────────────────────
// release ID → original year, persisted so repeat audits don't re-query Discogs for
// every tagged album. Master years don't change; delete the file to force a refresh.

const yearCachePath = () => path.join(userHome(), '.cache', 'music-audit', 'original-years.json');
let yearCache: Promise<Record<string, OriginalYear>> | undefined;

function loadYearCache(): Promise<Record<string, OriginalYear>> {
  yearCache ??= fs
    .readFile(yearCachePath(), 'utf8')
    .then((s) => JSON.parse(s) as Record<string, OriginalYear>)
    .catch(() => ({}));
  return yearCache;
}

async function saveYearCache(cache: Record<string, OriginalYear>): Promise<void> {
  try {
    await fs.mkdir(path.dirname(yearCachePath()), { recursive: true });
    await fs.writeFile(yearCachePath(), JSON.stringify(cache), 'utf8');
  } catch {
    // Non-fatal — e.g. a root-owned cache file when switching between sudo and non-sudo runs
  }
}

export async function fetchOriginalYear(releaseId: string, token: string): Promise<OriginalYear> {
  const cache = await loadYearCache();
  const cached = cache[releaseId];
  // Entries from before yearSource took a master's missing year from the reissue: fetched again.
  if (cached && (cached.yearSource || !cached.masterId)) return cached;
  const release = await fetchRelease(releaseId, token);
  const original: OriginalYear = {
    releaseId,
    year: release.year,
    ...(release.yearSource ? { yearSource: release.yearSource } : {}),
    releaseYear: release.releaseYear,
    ...(release.masterId ? { masterId: release.masterId } : {}),
  };
  cache[releaseId] = original;
  await saveYearCache(cache);
  return original;
}

// ── covers ────────────────────────────────────────────────────────────────────

/** The release's front cover (else its master's), and the master ID. */
export async function fetchReleaseCover(
  releaseId: string,
  token: string,
): Promise<{ cover?: CoverImage; masterId?: number }> {
  const data = await getRelease(releaseId, token);
  const cover =
    primaryImage(data.images) ?? (data.master_id ? (await fetchMaster(data.master_id, token)).cover : undefined);
  return { ...(cover ? { cover } : {}), ...(data.master_id ? { masterId: data.master_id } : {}) };
}

export async function fetchMasterCover(masterId: number, token: string): Promise<CoverImage | undefined> {
  return (await fetchMaster(masterId, token)).cover;
}

// Images are served by i.discogs.com, outside the API's rate limit.
export async function downloadImage(url: string): Promise<Buffer> {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Discogs image ${res.status}: ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

// Hashes of Discogs covers, persisted like the year cache: "r123" → { hash, masterId },
// "m456" → { hash }. A repeat audit compares covers without a Discogs request.
interface CoverHashEntry {
  hash?: string;
  masterId?: number;
}
const coverCachePath = () => path.join(userHome(), '.cache', 'music-audit', 'cover-hashes.json');
let coverCache: Promise<Record<string, CoverHashEntry>> | undefined;

function loadCoverCache(): Promise<Record<string, CoverHashEntry>> {
  coverCache ??= fs
    .readFile(coverCachePath(), 'utf8')
    .then((s) => JSON.parse(s) as Record<string, CoverHashEntry>)
    .catch(() => ({}));
  return coverCache;
}

async function cachedCoverHash(key: string, load: () => Promise<CoverHashEntry>): Promise<CoverHashEntry> {
  const cache = await loadCoverCache();
  if (cache[key]) return cache[key];
  const entry = await load();
  cache[key] = entry;
  try {
    await fs.mkdir(path.dirname(coverCachePath()), { recursive: true });
    await fs.writeFile(coverCachePath(), JSON.stringify(cache), 'utf8');
  } catch {
    // Non-fatal, as for the year cache
  }
  return entry;
}

/** Discogs cover hashes for checkCovers() (cover.ts), from the 150px thumbnails. */
export function discogsCoverSource(token: string): CoverSource {
  return {
    release: (releaseId) =>
      cachedCoverHash(`r${releaseId}`, async () => {
        const { cover, masterId } = await fetchReleaseCover(releaseId, token);
        const hash = cover ? await imageHash(await downloadImage(cover.uri150)) : undefined;
        return { ...(hash ? { hash } : {}), ...(masterId ? { masterId } : {}) };
      }),
    master: async (masterId) =>
      (
        await cachedCoverHash(`m${masterId}`, async () => {
          const cover = await fetchMasterCover(masterId, token);
          return cover ? { hash: await imageHash(await downloadImage(cover.uri150)) } : {};
        })
      ).hash,
  };
}

/** Test helper: forget in-memory caches. */
export function resetDiscogsCaches(): void {
  masterCache.clear();
  earliestVersionCache.clear();
  releaseCache.clear();
  discogsLimiter.reset();
  yearCache = undefined;
  coverCache = undefined;
}

// The format of an artist's discography entry ("2xCD, Comp", "RE + Cass", "DVD-V, PAL") as
// the names the search uses: counts dropped, Discogs' short forms spelt out.
const SHORT_FORMATS: Record<string, string> = {
  Cass: 'Cassette',
  Mcass: 'Microcassette',
  '8-Trk': '8-Track Cartridge',
  '4-Trk': '4-Track Cartridge',
  Reel: 'Reel-To-Reel',
  MD: 'Minidisc',
  'DVD-V': 'DVD',
  'DVD-A': 'DVD-Audio',
  Flexi: 'Flexi-disc',
  Lathe: 'Lathe Cut',
  'Betacam SP': 'VHS',
  Umatic: 'VHS',
  LP: 'Vinyl',
  '7"': 'Vinyl',
  '10"': 'Vinyl',
  '12"': 'Vinyl',
};
export const artistFormats = (format: string): string[] =>
  format
    .split(/\s*,\s*|\s+\+\s+/)
    .map((p) => p.trim().replace(/^\d+x/, ''))
    .filter(Boolean)
    .map((p) => SHORT_FORMATS[p] ?? p);

// ── an artist's discography (the deeper search, deep-search.ts) ──────────────

/** One entry of an artist's Discogs page: a master (with its main release) or a release. */
export interface ArtistRelease {
  id: number;
  type: 'master' | 'release';
  mainRelease?: number;
  title: string;
  year?: string;
  role: string; // "Main", "Appearance", "TrackAppearance", …
  format?: string; // releases only: "CD, Comp"
  artist?: string;
}

interface RawArtistRelease {
  id: number;
  type?: string;
  main_release?: number;
  title?: string;
  year?: number;
  role?: string;
  format?: string;
  artist?: string;
}

// The artist's entries, page by page (100 each), up to `pages` pages.
export async function fetchArtistReleases(artistId: number, token: string, pages = 5): Promise<ArtistRelease[]> {
  const all: ArtistRelease[] = [];
  for (let page = 1; page <= pages; page++) {
    const res = await discogsGet(
      `${API}/artists/${artistId}/releases?sort=year&per_page=100&page=${page}`,
      authHeaders(token),
    );
    const data = (await res.json()) as { releases?: RawArtistRelease[]; pagination?: { pages?: number } };
    for (const r of data.releases ?? []) {
      if (r.type !== 'master' && r.type !== 'release') continue;
      all.push({
        id: r.id,
        type: r.type,
        ...(r.main_release ? { mainRelease: r.main_release } : {}),
        title: cleanTitleArtists(r.title?.trim() ?? '', [r.artist]),
        ...(r.year ? { year: String(r.year) } : {}),
        role: r.role ?? '',
        ...(r.format ? { format: r.format } : {}),
        ...(r.artist ? { artist: cleanArtistName(r.artist) } : {}),
      });
    }
    if (page >= (data.pagination?.pages ?? 1)) break;
  }
  return all;
}

// The first artist a name search finds, for a release without an artist ID.
export async function searchArtistId(name: string, token: string): Promise<number | undefined> {
  const url = new URL(`${API}/database/search`);
  url.searchParams.set('type', 'artist');
  url.searchParams.set('q', name);
  url.searchParams.set('per_page', '5');
  const res = await discogsGet(url.toString(), authHeaders(token));
  const data = (await res.json()) as { results?: Array<{ id: number }> };
  return data.results?.[0]?.id;
}

// A release's tracklist, the raw one (suites as Discogs lists them).
export async function fetchRawTracklist(releaseId: number, token: string): Promise<RawTrack[]> {
  return (await getRelease(String(releaseId), token)).tracklist ?? [];
}
