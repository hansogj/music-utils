import { isSubPositionList, type NumberedTrack } from './discogs.js';
import { dice } from './similarity.js';

// When a folder and a tracklist differ in length, the titles may still line up: Discogs lists
// one piece as lettered tracks (3a, 3b, 3c) that the folder holds as one file, or a folder
// splits one track across two files ("Song pt 1", "Song pt 2"). alignByTitle() finds that.

export interface AlignedTrack extends NumberedTrack {
  // How well the file's title matches (0–1).
  score: number;
  kind: 'one' | 'join' | 'split';
  // The release tracks this one stands for (a join: several).
  parts: NumberedTrack[];
}

// Most tracks one file holds (a join), and most files one track is split over: Discogs lists
// a piece of seven files as one track "1-7".
const MAX_JOIN = 4;
const MAX_SPLIT = 12;
// Every row must match at least this well, or there is no alignment.
const MIN_ROW = 0.5;
// A split file's title, its part marker left out, must match the track this well.
const MIN_SPLIT = 0.8;
// A join of tracks that aren't parts of one piece (siblings()): the joined title must match this much better.
const JOIN_MARGIN = 0.15;
// A join or split costs a little, so plain 1:1 rows win a tie.
const GROUP_COST = 0.05;

const LETTERED = /^(.*\d)\s*[a-z]$/i;
const DOTTED = /^(\d+)\.\d+$/;

// Tracks Discogs lists as parts of one piece, which a folder may hold as one file:
// - lettered: 3a / 3b / 3c, B2a / B2b;
// - dotted, in a list of plain numbers (isSubPositionList()): 10.1 / 10.2 / 10.3;
// - plain tracks titled as parts: "Northern Lands Part I" / "Northern Lands Part II". Their
//   title without the marker ("Northern Lands") is returned to score the file's title against.
function siblings(group: NumberedTrack[], dotted: boolean): { stem?: string } | undefined {
  const same = (bases: Array<string | undefined>) => bases.every((b) => b !== undefined && b === bases[0]);
  if (same(group.map((t) => t.position.trim().match(LETTERED)?.[1]))) return {};
  if (dotted && same(group.map((t) => t.position.trim().match(DOTTED)?.[1]))) return {};
  const stems = group.map((t) =>
    withoutPartMarker(t.title) !== t.title.trim() ? withoutPartMarker(t.title) : undefined,
  );
  if (same(stems.map((s) => s?.toLowerCase()))) return { stem: stems[0] };
  return undefined;
}

const PART_MARKER =
  /[\s,:-]*(?:[([]\s*)?(?:\b(?:part|pt\.?|del|teil|parte)\s*(?:\d+|[ivx]+|one|two|three|four)|\bcont(?:inued|\.|'d)?)\s*[)\]]?\.?\s*$/i;

export const withoutPartMarker = (title: string) => title.replace(PART_MARKER, '').trim();

interface Move {
  files: number;
  tracks: number;
  score: number;
}

// Each file's title against a group of release tracks starting at j.
function moves(local: string[], tracks: NumberedTrack[], i: number, j: number, dotted: boolean): Move[] {
  const out: Move[] = [];
  const one = dice(local[i], tracks[j].title);
  if (one >= MIN_ROW) out.push({ files: 1, tracks: 1, score: one });
  for (let k = 2; k <= MAX_JOIN && j + k <= tracks.length; k++) {
    const group = tracks.slice(j, j + k);
    const joined = dice(local[i], group.map((t) => t.title).join(' / '));
    const parts = siblings(group, dotted);
    if (!parts && joined < one + JOIN_MARGIN) continue;
    const score = Math.max(one, joined, parts?.stem ? dice(local[i], parts.stem) : 0);
    if (score >= MIN_ROW) out.push({ files: 1, tracks: k, score });
  }
  for (let k = 2; k <= MAX_SPLIT && i + k <= local.length; k++) {
    const scores = local.slice(i, i + k).map((t) => dice(withoutPartMarker(t), tracks[j].title));
    if (scores.some((s) => s < MIN_SPLIT)) break;
    out.push({ files: k, tracks: 1, score: scores.reduce((a, b) => a + b, 0) / k });
  }
  return out;
}

const span = (group: NumberedTrack[]) =>
  group.length === 1 ? group[0].position : `${group[0].position}–${group[group.length - 1].position}`;

// One release track per local title, in order, when every title lines up with a track or a
// group of them and every track is used; undefined when the counts match or nothing fits.
export function alignByTitle(local: string[], tracks: NumberedTrack[]): AlignedTrack[] | undefined {
  if (local.length === tracks.length || local.length === 0 || tracks.length === 0) return undefined;
  const n = local.length;
  const dotted = isSubPositionList(tracks);
  const m = tracks.length;
  // best[i][j]: the best total over the first i files and j tracks; how[i][j]: its last move.
  const best: number[][] = Array.from({ length: n + 1 }, () => Array<number>(m + 1).fill(-Infinity));
  const how: Array<Array<Move | undefined>> = Array.from({ length: n + 1 }, () => Array<Move | undefined>(m + 1));
  best[0][0] = 0;
  for (let i = 0; i < n; i++)
    for (let j = 0; j < m; j++) {
      if (best[i][j] === -Infinity) continue;
      for (const mv of moves(local, tracks, i, j, dotted)) {
        const total = best[i][j] + mv.score * mv.files - (mv.files + mv.tracks > 2 ? GROUP_COST : 0);
        if (total > best[i + mv.files][j + mv.tracks]) {
          best[i + mv.files][j + mv.tracks] = total;
          how[i + mv.files][j + mv.tracks] = mv;
        }
      }
    }
  if (best[n][m] === -Infinity) return undefined;

  const rows: AlignedTrack[] = [];
  for (let i = n, j = m; i > 0;) {
    const mv = how[i][j]!;
    i -= mv.files;
    j -= mv.tracks;
    const group = tracks.slice(j, j + mv.tracks);
    const first = group[0];
    if (mv.tracks > 1)
      rows.unshift({
        ...first,
        title: group.map((t) => t.title).join(' / '),
        position: span(group),
        score: mv.score,
        kind: 'join',
        parts: group,
      });
    else
      for (let k = mv.files - 1; k >= 0; k--)
        rows.unshift({
          ...first,
          title: mv.files > 1 ? `${first.title} (Part ${k + 1})` : first.title,
          score: mv.files > 1 ? dice(withoutPartMarker(local[i + k]), first.title) : mv.score,
          kind: mv.files > 1 ? 'split' : 'one',
          parts: group,
        });
  }
  return rows.map((r, i) => ({ ...r, no: i + 1 }));
}

// "03 ← 3a–3c joined", "05–06 ← 5 split": the rows that aren't one to one.
export function describeAlignment(rows: AlignedTrack[], fileNo: (i: number) => number): string[] {
  const pad = (no: number) => String(no).padStart(2, '0');
  const out: string[] = [];
  rows.forEach((r, i) => {
    if (r.kind === 'join') out.push(`${pad(fileNo(i))} ← ${r.position} joined`);
    if (r.kind === 'split' && rows[i - 1]?.parts[0] !== r.parts[0]) {
      const last = rows.findLastIndex((o) => o.parts[0] === r.parts[0]);
      out.push(`${pad(fileNo(i))}–${pad(fileNo(last))} ← ${r.parts[0].position} split`);
    }
  });
  return out;
}
