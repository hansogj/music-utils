import { fitTracklist } from '@hansogj/discogs-item-lookup/format';
import chalk from 'chalk';

import { sortArtist } from '../articles.js';
import { matchNames } from '../checks/names.js';
import { parseTrackNames } from '../checks/names.js';
import { deepSearch } from '../deep-search.js';
import {
  expectedFirstTrack,
  type SiblingDisc,
  siblingDiscs,
  siblingReleaseId,
  siblingWithRelease,
} from '../disc-siblings.js';
import { describeSlice, type DiscSlice, type DiscSliceContext, sliceForDisc, windowAt } from '../disc-split.js';
import {
  fetchRelease,
  fitsFolder,
  numberTracklist,
  pickMasterVersion,
  resolveReleaseId,
  searchArtistId,
} from '../discogs.js';
import { writeInfoTxt } from '../info-txt.js';
import { LiveProgress } from '../progress.js';
import { interactive } from '../rate-limit.js';
import { type AlbumAudit, type DiscogsSearchResult } from '../types.js';
import {
  albumMetaFromLayout,
  askNameChanges,
  askSetAux,
  chooseArtist,
  musicFilesIn,
  noteYearKept,
  planFolderRename,
  planNameChanges,
  splitArtistBrackets,
} from './folder.js';
import { ask, BackSignal } from './prompt.js';
import { listenForEscape, parseReleaseRef, pickRelease } from './release-picker.js';
import { offerFileRenames, tagFromTracklist } from './tagging.js';

// The Discogs tagging action: release choice, disc slice, tag write, info.txt, renames.

export interface RepairAction {
  label: string;
  // May return what was done, for the repair log, when it differs from the label.
  // deeper: the Discogs action starts with the deeper search (the opening menu's [d]);
  // releaseId: tag from that release, unasked (--auto); suggested: from the suggested
  // release, without the release ID prompt (the opening menu's [1]).
  run: (opts?: { deeper?: boolean; releaseId?: string; suggested?: boolean }) => Promise<string | void>;
  discogs?: boolean; // the Discogs release tagging action
  // The release the action suggests, and what the label says of it ("4017203 — Magdalena -
  // Lanean Sartzen, CD, 54% match").
  suggestion?: { id: string; text: string };
  // A sure choice: with --auto it runs without the menu when it is [1].
  auto?: boolean;
}

interface SuggestedRelease {
  id: string;
  source: string;
}

// The release the album is already tagged with, when every tagged track agrees.
export function taggedReleaseId(audit: AlbumAudit): SuggestedRelease | undefined {
  const ids = new Set(audit.tracks.map((t) => t.tags.discogsReleaseId?.trim()).filter(Boolean));
  return ids.size === 1 ? { id: [...ids][0] as string, source: 'tags' } : undefined;
}

// --auto: the least title match (rounded %) the ★ hit needs, and how far below it every
// hit from another album (master) must be.
export const AUTO_MIN_MATCH = 95;
export const AUTO_MARGIN = 10;

const matchPct = (hit: { matchScore?: number }): number | undefined =>
  hit.matchScore === undefined ? undefined : Math.round(hit.matchScore * 100);

// --auto: the ★ search hit, when it is sure: a title match of AUTO_MIN_MATCH% or more with
// exactly as many tracks as the folder, no hit from another album within AUTO_MARGIN points,
// for an album without a release ID that isn't one disc folder of a set.
export function autoRelease(audit: AlbumAudit): string | undefined {
  const [top, ...rest] = audit.discogsResults ?? [];
  if (!top || audit.releaseId) return undefined;
  if (parseInt(albumMetaFromLayout(audit.layout).noOfDiscs, 10) > 1) return undefined;
  const pct = matchPct(top);
  if (pct === undefined || pct < AUTO_MIN_MATCH) return undefined;
  if (top.trackCount !== audit.tracks.length) return undefined;
  const otherAlbum = (hit: DiscogsSearchResult) =>
    hit.id !== top.id && (top.masterId === undefined || hit.masterId !== top.masterId);
  const close = rest.some((hit) => otherAlbum(hit) && (matchPct(hit) ?? -Infinity) > pct - AUTO_MARGIN);
  return close ? undefined : String(top.id);
}

export async function discogsActionFor(
  audit: AlbumAudit,
  token: string,
  suggested?: SuggestedRelease,
): Promise<RepairAction> {
  const meta = albumMetaFromLayout(audit.layout);
  const files = await musicFilesIn(audit.layout.albumPath);
  const siblings = await siblingDiscs(audit.layout);
  return buildDiscogsAction(audit, token, meta, files, siblings, suggested);
}

// Which part of the release this folder is: all of it, or one disc of a split album.
// Asks when the release gives no disc split and the place can't be confirmed by titles.
async function chooseDiscSlice(
  numbered: ReturnType<typeof numberTracklist>,
  ctx: DiscSliceContext & { localTotal?: number },
): Promise<DiscSlice | undefined> {
  let slice = sliceForDisc(numbered, ctx);
  if (slice.method === 'whole') return slice;
  const disc = `Disc ${ctx.disc}∕${ctx.noOfDiscs}`;
  const show = () => {
    const score = slice.score !== undefined ? `, ${Math.round(slice.score * 100)}% title match` : '';
    const how = slice.method === 'positions' ? '' : slice.method === 'titles' ? ' — placed by titles' : '';
    console.log(chalk.cyan(`  ${disc} → release ${describeSlice(slice)}${score}${how}`));
    // Placed by position, not by the release's own disc numbering: show the pairing.
    if (slice.method !== 'positions') {
      slice.tracks.forEach((t, i) =>
        console.log(
          chalk.dim(
            `    ${String(i + 1).padStart(2, '0')} ${ctx.localNames[i] || '?'}  →  ${t.position ? `${t.position} ` : ''}${t.title}`,
          ),
        ),
      );
    }
  };
  if (slice.method === 'positions') {
    show();
    return slice;
  }
  if (ctx.localTotal !== undefined && ctx.localTotal !== slice.total) {
    console.log(
      chalk.yellow(
        `  ⚠ The release has ${slice.total} tracks, your ${ctx.noOfDiscs} disc folders ${ctx.localTotal}: it may split the songs differently`,
      ),
    );
  }
  if (slice.method === 'unknown') {
    console.log(
      chalk.yellow(
        `  ⚠ The release has no disc split, and neither the titles nor the other disc folders tell where ${disc} starts.`,
      ),
    );
  } else {
    show();
  }
  while (true) {
    const again =
      slice.method === 'unknown'
        ? 'n'
        : (await ask('  [Enter] OK   [n] Start at another track   [o] Start album over: ')).trim().toLowerCase();
    if (again !== 'n') return slice;
    const answer = (
      await ask(`  ${disc} starts at release track (1–${slice.total})   [s] Skip   [o] Start album over: `)
    )
      .trim()
      .toLowerCase();
    // s / Enter: skip the Discogs tagging (unknown split) or back to the OK menu.
    if (answer === '' || answer === 's') {
      if (slice.method === 'unknown') return undefined;
      continue;
    }
    const n = parseInt(answer, 10);
    if (!(n >= 1 && n <= slice.total)) {
      // Unknown split: the loop asks the start track again; else back to the OK menu.
      console.log(chalk.yellow(`  Not a track from 1 to ${slice.total}.`));
      continue;
    }
    slice = windowAt(numbered, n - 1, ctx);
    show();
  }
}

function buildDiscogsAction(
  audit: AlbumAudit,
  token: string,
  meta: ReturnType<typeof albumMetaFromLayout>,
  files: { name: string; ext: 'flac' | 'mp3' }[],
  siblings: SiblingDisc[],
  suggestedRelease?: SuggestedRelease,
): RepairAction {
  // A release the album is known to be (tags, comment, info.txt) beats a search hit:
  // a search can only find editions by title, not the one with these bonus tracks.
  // For a split album, the release the other disc folders were tagged from.
  const fromSiblings = siblingReleaseId(siblings);
  const suggested =
    suggestedRelease ??
    taggedReleaseId(audit) ??
    (fromSiblings ? { id: fromSiblings, source: 'the other disc folder' } : undefined);
  const folderDisc = parseInt(meta.discNumber, 10);
  const noOfDiscs = parseInt(meta.noOfDiscs, 10);
  const topResult = audit.discogsResults?.[0];
  const suggestion = suggested
    ? { id: suggested.id, text: `${suggested.id}, from ${suggested.source}` }
    : topResult
      ? {
          id: String(topResult.id),
          text: `${topResult.id} — ${topResult.title}${topResult.format?.[0] ? `, ${topResult.format[0]}` : ''}${
            topResult.owned ? ', in collection' : ''
          }${topResult.matchScore !== undefined ? `, ${Math.round(topResult.matchScore * 100)}% match` : ''}`,
        }
      : undefined;
  const label = `Tag from Discogs release ID${suggestion ? ` (suggested: ${suggestion.text})` : ''}`;

  // A typed release ID, master ID or URL → a release ID ('' when it can't be used).
  const resolveTyped = async (input: string): Promise<string> => {
    const ref = parseReleaseRef(input);
    if (ref?.type !== 'master') return ref?.id ?? '';
    try {
      if (noOfDiscs > 1) {
        const picked = await pickMasterVersion(ref.id, token, {
          disc: folderDisc,
          noOfDiscs,
          localCount: files.length,
        });
        console.log(chalk.dim(`  Master m${ref.id} → release r${picked.releaseId} (${picked.why})`));
        return picked.releaseId;
      }
      const id = await resolveReleaseId(ref, token);
      console.log(chalk.dim(`  Master m${ref.id} → main release r${id}`));
      return id;
    } catch (err) {
      console.log(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
      return '';
    }
  };
  const deeper = (artistId?: number) => deeperSearch(audit, token, artistId, files, siblings, resolveTyped);

  return {
    label,
    discogs: true,
    suggestion,
    // interactive(): its Discogs requests go ahead of the background scan's.
    run: (opts) =>
      interactive(async () => {
        const results = audit.discogsResults ?? [];
        // The opening menu's [d]: a release from the artist's discography, tagged straight away.
        const deepPick = opts?.releaseId ?? (opts?.deeper ? await deeper() : undefined);
        if (opts?.deeper && !deepPick) return;
        // Another disc folder of the set was tagged already: its release first, then its brackets.
        const fromDisc = deepPick ? undefined : siblingWithRelease(siblings);
        const sameAsDisc =
          !!fromDisc &&
          (await ask(`    Use the same release ID [r${fromDisc.releaseId}] as Disc ${fromDisc.disc}? [Y/n] `))
            .trim()
            .toLowerCase() !== 'n';
        if (fromDisc && sameAsDisc) {
          const aux = await askSetAux(audit.layout, fromDisc);
          if (aux !== undefined && aux !== 'same') planFolderRename(audit.layout, { aux });
        }
        // After a no, the other disc's release isn't suggested again.
        const declined = fromDisc && !sameAsDisc ? fromDisc.releaseId : undefined;
        const ownId = suggested?.id !== declined ? suggested?.id : undefined;
        const topId = ownId ?? (topResult ? String(topResult.id) : '');

        // Retry loop: re-prompt if the fetch fails (e.g. Discogs 500, bad ID).
        let release: Awaited<ReturnType<typeof fetchRelease>> | undefined;
        let releaseId = deepPick ?? (sameAsDisc ? fromDisc!.releaseId! : '');
        let prompt = !sameAsDisc && !deepPick;
        // [1] in the opening menu: the release it showed, unless that was the other disc's, declined.
        if (prompt && opts?.suggested && suggestion && suggestion.id !== declined) {
          releaseId = suggestion.id;
          prompt = false;
        }
        // Starts over with another release when one is picked from the deeper search.
        while (true) {
          while (!release) {
            if (!prompt) prompt = true;
            else {
              const browseHint = results.length > 0 ? '  (b to browse list)' : '';
              const input = (await ask(`    Release ID [${releaseId || topId || 'enter ID'}]${browseHint}: `)).trim();

              if (input === 'b' && results.length > 0) {
                const picked = await pickRelease(results);
                if (picked === null) throw new BackSignal(); // Esc → back to action menu
                // undefined: the "enter different ID" row (or no TTY for the list) → ask again
                if (picked === undefined) continue;
                releaseId = picked;
              } else if (input) {
                releaseId = await resolveTyped(input);
                if (!releaseId) continue; // unrecognised, or a master that failed: ask again
              } else if (!releaseId) {
                releaseId = topId; // Enter with no input → use suggested ID
              }
              // Enter with existing releaseId (retry after error) → keep it
            }

            if (!releaseId) {
              console.log(chalk.yellow('  Skipped — no release ID'));
              return;
            }

            console.log(chalk.dim(`  Fetching release ${releaseId}...`));
            try {
              release = await fetchRelease(releaseId, token);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.log(chalk.red(`  ✗ ${msg}`));
              const retry = await ask('  Try a different release ID? [y/N] ');
              if (retry.toLowerCase() !== 'y') return;
              releaseId = ''; // clear so prompt shows fresh
            }
          }

          // Suites as one track or several, as fits the folder's files (Dice's "War; a) Ouverture").
          const tracklist = fitTracklist(
            release.rawTracklist ?? release.tracklist,
            fitsFolder(audit.layout.albumFolder, files.length),
          );
          if (tracklist.length === 0) {
            console.log(chalk.yellow('  No tracks found on this release'));
            return;
          }

          // Always the original (master) year and title — a 1989 reissue of a 1970 album is tagged 1970.
          const year = release.year ?? meta.year;
          const album = release.title?.trim() || meta.album;
          if (release.year && release.releaseYear && release.releaseYear !== release.year)
            console.log(
              chalk.dim(
                `  Year: ${release.year} (original, master m${release.masterId}) — this release ${release.releaseYear}`,
              ),
            );
          const masterId = release.masterId;
          const genreValue = [...(release.genres ?? []), ...(release.styles ?? [])].slice(0, 4).join(', ');
          const releaseUrl = `https://www.discogs.com/release/${releaseId}`;

          // For a "(Disc n∕m)" folder only that disc's part of the release is used.
          const names = new Map(matchNames(audit.tracks).map((n, i) => [audit.tracks[i].fileName, n]));
          const slice = await chooseDiscSlice(numberTracklist(tracklist), {
            disc: folderDisc,
            noOfDiscs,
            localNames: files.map((f) => names.get(f.name) ?? ''),
            localCount: files.length,
            expectedFirst: expectedFirstTrack(folderDisc, siblings),
            // All disc folders present: their tracks together, to compare with the release.
            localTotal:
              siblings.length === noOfDiscs - 1 ? siblings.reduce((n, s) => n + s.trackCount, files.length) : undefined,
          });
          if (!slice) {
            console.log(chalk.dim('  Skipped.'));
            return;
          }
          const discTracks = slice.tracks;
          const artist = await chooseArtist(audit.layout, audit.tracks, release);
          // Title, then year, asked before writing: the tags follow the year answer.
          const changes = await askNameChanges(audit.layout, meta, release);
          const tagYear = changes.keptYear ?? year;
          // Tags and info.txt get the folder's brackets too ("Dionysos [Canada]"): same-named
          // artists stay apart in a player, as they do in the folders.
          const fullArtist = `${artist}${splitArtistBrackets(audit.layout.artistName).brackets}`;
          const tagged = await tagFromTracklist(audit, files, names, discTracks, {
            folderDisc,
            source: `Discogs r${releaseId}`,
            deeper: () => deeper(release!.artistId),
            countWarning: (extra) => {
              const what = slice.method === 'whole' ? 'Discogs has' : `Disc ${folderDisc} on Discogs has`;
              return extra > 0
                ? `${what} ${extra} more track(s) — may be a bonus edition`
                : `${what} ${-extra} fewer track(s) — may be a different pressing`;
            },
            tags: ({ no, discNumber, total, title }) => ({
              // As music-utils tags it: "Beatles, The" with artist.sortArticles on.
              ARTIST: sortArtist(fullArtist),
              ALBUMARTIST: sortArtist(fullArtist),
              ALBUM: album,
              TRACKNUMBER: `${no}/${total}`,
              DISCNUMBER: discNumber,
              ...(tagYear ? { DATE: tagYear, ORIGINALDATE: tagYear } : {}),
              ...(title ? { TITLE: title } : {}),
              ...(genreValue ? { GENRE: genreValue } : {}),
              COMMENT: releaseUrl,
              DISCOGS_RELEASE_ID: releaseId,
              // Same across pressings (FLAC rip vs mp3 copy); empty clears a stale one.
              DISCOGS_MASTER_ID: masterId ? String(masterId) : '',
            }),
          });
          if (!tagged) return;
          if ('pick' in tagged) {
            releaseId = tagged.pick;
            release = undefined;
            prompt = false;
            continue;
          }
          // ── write info.txt ─────────────────────────────────────────────────
          try {
            const written = await writeInfoTxt(audit.layout.albumPath, { ...release, tracklist }, fullArtist, {
              discNumber: meta.discNumber,
              noOfDiscs: meta.noOfDiscs,
            });
            console.log(chalk.dim(written ? '  ✓ info.txt written' : '  ✓ info.txt unchanged'));
          } catch {
            // Non-fatal — tag write already succeeded
          }

          await offerFileRenames(audit.layout.albumPath, files, tagged, 'Discogs titles');

          // ── ask about folder renames; they run after the album's other fixes ─
          if (changes.keptYear && release.year) await noteYearKept(audit.layout, changes.keptYear, release.year);
          const plan = await planNameChanges(audit.layout, changes, artist, release.year);
          if (plan) {
            planFolderRename(audit.layout, plan);
            console.log(chalk.dim("  → folder rename runs after this album's other fixes"));
          }
          return `Tagged from Discogs release ${releaseId}`;
        }
      }),
  };
}

// [d] at the track count warning or in the opening menu: the artist's discography scored by
// the album's titles (every disc folder's, for a set); a release picked from the ranked list
// or typed after "Enter a different release ID…", or undefined.
async function deeperSearch(
  audit: AlbumAudit,
  token: string,
  knownArtistId: number | undefined,
  files: { name: string }[],
  siblings: SiblingDisc[],
  resolveTyped: (input: string) => Promise<string>,
): Promise<string | undefined> {
  const artistName = splitArtistBrackets(audit.layout.artistName).name;
  const artistId = knownArtistId ?? (await searchArtistId(artistName, token).catch(() => undefined));
  if (!artistId) {
    console.log(chalk.yellow(`  No Discogs artist found for ${artistName}`));
    return undefined;
  }
  const meta = albumMetaFromLayout(audit.layout);
  const names = new Map(matchNames(audit.tracks).map((n, i) => [audit.tracks[i].fileName, n]));
  const own = files.map((f) => names.get(f.name) ?? '');
  const others = await Promise.all(
    [...siblings]
      .sort((a, b) => a.disc - b.disc)
      .map(async (s) => ({
        disc: s.disc,
        names: parseTrackNames((await musicFilesIn(s.albumPath)).map((f) => f.name)).map((p) => p.title ?? ''),
      })),
  );
  const folderDisc = parseInt(meta.discNumber, 10);
  const localNames = [
    ...others.filter((o) => o.disc < folderDisc),
    { disc: folderDisc, names: own },
    ...others.filter((o) => o.disc > folderDisc),
  ].flatMap((o) => o.names);

  let done = 0;
  let total = 0;
  const live = new LiveProgress(`Searching ${artistName} on Discogs (Esc stops)`, () => ({ done, total })).start();
  const esc = listenForEscape();
  let results;
  try {
    results = await deepSearch({
      artistId,
      artistName,
      localNames,
      ...(meta.year ? { year: parseInt(meta.year, 10) } : {}),
      token,
      progress: (d, t) => {
        done = d;
        total = t;
      },
      stopped: esc.pressed,
    });
  } catch (err) {
    console.log(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
    return undefined;
  } finally {
    esc.stop();
    live.stop();
  }
  if (results.length === 0) {
    console.log(chalk.yellow(`  Nothing in ${artistName}'s discography holds these tracks`));
    return undefined;
  }
  console.log(chalk.dim(`  ${artistName}: ${results.length} release(s) hold some of the ${localNames.length} tracks`));
  const picked = await pickRelease(results.slice(0, 15));
  if (picked !== undefined) return picked ?? undefined; // null: Esc
  // "Enter a different release ID…" (or no terminal for the list): typed here.
  while (true) {
    const input = (await ask('    Release ID (Enter = back): ')).trim();
    if (!input) return undefined;
    const id = await resolveTyped(input);
    if (id) return id;
  }
}
