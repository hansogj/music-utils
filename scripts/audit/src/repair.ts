import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import chalk from 'chalk';

import { albumQuality } from './audio-quality.js';
import { withoutSolvedCoverIssues } from './cover.js';
import { LiveProgress, progressBar } from './progress.js';
import { folderFiles, printAlbumTable } from './repair/album-table.js';
import { autoRelease, discogsActionFor, type RepairAction, taggedReleaseId } from './repair/discogs-action.js';
import {
  applyFolderRename,
  askSkipAux,
  musicFilesIn,
  pendingFolderRenames,
  planFolderRename,
  resetRepairSession,
  yearAnswered,
} from './repair/folder.js';
import { repairActions } from './repair/issue-actions.js';
import {
  ask,
  BackSignal,
  closeRl,
  IgnoreSignal,
  PromptSignal,
  QuitSignal,
  RestartSignal,
  SetAsideSignal,
  setRestartable,
  withAuto,
} from './repair/prompt.js';
import { AuditStream, type RepairEvent, type ScanProgress } from './repair/stream.js';
import { tagFromPaste } from './repair/tagging.js';
import { printFolderTree } from './repair/tree.js';
import { type AlbumAudit, type AlbumLayout, type Issue } from './types.js';
import { albumLocation, ignoredByHand, writeIgnoreMarker } from './walk.js';

export { formatSummary } from './repair/album-table.js';
export { resetRepairSession, splitArtistBrackets } from './repair/folder.js';
export { setPrompt } from './repair/prompt.js';
export { AuditStream, type RepairEvent, type ScanProgress } from './repair/stream.js';

// ── error handler ────────────────────────────────────────────────────────────

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function handleRepairError(err: unknown): void {
  const msg = errorText(err);
  if (msg.includes('EACCES') || msg.includes('EPERM')) {
    console.log(chalk.red(`  ✗ Permission denied — re-run with sudo:`));
    console.log(chalk.dim(`    sudo music-audit --repair --root ...`));
  } else {
    console.log(chalk.red(`  ✗ Failed: ${msg}`));
  }
}

// ── one album ─────────────────────────────────────────────────────────────────

export interface RepairAlbumContext {
  token?: string;
  retag?: boolean;
  // --auto: sure choices (a 100% Discogs hit, the Discogs cover) are taken unasked.
  auto?: boolean;
  // Tag from Discogs before the issues: albums without a release ID (with --retag, all).
  discogsFirst?: boolean;
  // Scans the album again from disk. Called after every fix, so the next issue shown
  // reflects the files as they are now (a Discogs retag can solve or change later issues).
  reaudit?: (layout: AlbumLayout) => Promise<AlbumAudit>;
  logEvent: (e: Omit<RepairEvent, 'ts' | 'session'>) => Promise<void>;
  /** Background scan progress, shown in the album header. */
  scanProgress?: ScanProgress;
}

// Re-reads the album from disk into `audit`. False when there's no re-scan or it failed.
async function rescanAlbum(audit: AlbumAudit, reaudit: RepairAlbumContext['reaudit']): Promise<boolean> {
  if (!reaudit) return false;
  try {
    const fresh = await reaudit(audit.layout);
    audit.tracks = fresh.tracks;
    // An artist folder rename waiting to run last will give the folder the tags' name.
    const renaming = !!pendingFolderRenames.get(audit.layout)?.artist;
    // The year was answered this run (a Discogs rename waits to run last): not asked again.
    const yearDone = yearAnswered(audit.layout);
    audit.issues = fresh.issues.filter(
      (i) => !(renaming && i.code.startsWith('ARTIST_')) && !(yearDone && i.code === 'YEAR_NOT_ORIGINAL'),
    );
    if (fresh.originalYear) audit.originalYear = fresh.originalYear;
    return true;
  } catch (err) {
    console.log(chalk.yellow(`  ⚠ Re-scan failed: ${errorText(err)}`));
    return false;
  }
}

// [i] Skip and ignore: the marker makes later runs leave the album alone. Changes already
// written stay; a pending folder rename is dropped, as on a restart.
async function ignoreAlbum(audit: AlbumAudit, ctx: RepairAlbumContext): Promise<void> {
  pendingFolderRenames.delete(audit.layout);
  const album = albumLocation(audit.layout);
  try {
    const reason = ignoredByHand();
    await writeIgnoreMarker(audit.layout.albumPath, reason);
    console.log(chalk.dim(`  ⏭  Ignored from now on (.ignore-music-audit: ${reason})`));
    await ctx.logEvent({ album, issue: 'IGNORE', severity: 'MODERATE', action: 'ignored album', result: 'skipped' });
  } catch (err) {
    handleRepairError(err);
    await ctx.logEvent({
      album,
      issue: 'IGNORE',
      severity: 'MODERATE',
      action: 'ignored album',
      result: 'failed',
      error: errorText(err),
    });
  }
}

// Steps through one album's issues. Answering "o" at any prompt starts the album over:
// decisions not yet carried out (a folder rename) are dropped, the album is re-scanned
// and shown from the top. Changes already written to the files stay. "q" or Ctrl+C at any
// prompt (confirmed) quits, after the folder rename the user agreed to.
export async function repairAlbum(audit: AlbumAudit, ctx: RepairAlbumContext): Promise<'next' | 'quit'> {
  const initialIssues = [...audit.issues];
  setRestartable(true);
  try {
    while (true) {
      try {
        return await repairAlbumPass(audit, ctx);
      } catch (err) {
        if (err instanceof IgnoreSignal) {
          await ignoreAlbum(audit, ctx);
          return 'next';
        }
        if (err instanceof SetAsideSignal) {
          pendingFolderRenames.delete(audit.layout);
          await ctx.logEvent({
            album: albumLocation(audit.layout),
            issue: 'FOLDER_CLASH',
            severity: 'MODERATE',
            action: `Set aside in ${err.heldAt}: "${path.basename(err.existing)}" was there already`,
            result: 'fixed',
          });
          return 'next';
        }
        if (err instanceof QuitSignal) {
          await applyPendingFolderRename(audit.layout, ctx);
          await ctx.logEvent({
            album: albumLocation(audit.layout),
            issue: 'QUIT',
            severity: 'MODERATE',
            action: 'quit',
            result: 'skipped',
          });
          console.log(chalk.dim('\n  Repair aborted.'));
          return 'quit';
        }
        if (!(err instanceof RestartSignal)) throw err;
        pendingFolderRenames.delete(audit.layout);
        const loc = albumLocation(audit.layout);
        await ctx.logEvent({
          album: loc,
          issue: 'RESTART',
          severity: 'MODERATE',
          action: 'Start album over',
          result: 'no-action',
        });
        console.log(
          chalk.cyan(
            '\n  ↺ Starting this album over. Changes already written to the files stay; a pending folder rename is dropped.',
          ),
        );
        if (!(await rescanAlbum(audit, ctx.reaudit))) audit.issues = [...initialIssues];
      }
    }
  } finally {
    setRestartable(false);
  }
}

// "Album 3 of 17 so far · Scan ▕████░░░░▏ 120/340  35%" while the background scan runs —
// the album count grows as the scan finds more — then "Album 18 of 41 · Scan done: 340 albums".
export function scanLine({ done, total, found, taken }: ScanProgress): string {
  const scanning = done < total;
  const album = taken ? `Album ${taken} of ${found ?? taken}${scanning ? ' so far' : ''} · ` : '';
  const scan = scanning ? `Scan ${progressBar(done, total)}` : `Scan done: ${total} album${total !== 1 ? 's' : ''}`;
  return `   ${album}${scan}`;
}

// The Discogs step that opens an album without a release ID: tag from a release, paste the
// tracklist, go on to the issues one by one, or skip the album. 'tagged' and 'issues' go
// on to the album's issues (after a re-scan).
async function discogsFirstStep(
  audit: AlbumAudit,
  token: string,
  ctx: RepairAlbumContext,
): Promise<'tagged' | 'issues' | 'skip'> {
  const loc = albumLocation(audit.layout);
  const log = (action: string, result: RepairEvent['result'], error?: string) =>
    ctx.logEvent({ album: loc, issue: 'DISCOGS', severity: 'MODERATE', action, result, error });
  const known = audit.releaseId;
  const suggested = known && !taggedReleaseId(audit) ? { id: known, source: 'comment / info.txt' } : undefined;
  const found = !!known || (audit.discogsResults?.length ?? 0) > 0;
  // --auto: a sure hit is tagged unasked, prompts with a sure answer too; once per album.
  let sure = ctx.auto ? autoRelease(audit) : undefined;

  while (true) {
    const discogs = await discogsActionFor(audit, token, suggested);
    if (sure) {
      const top = audit.discogsResults![0];
      console.log(chalk.cyan(`\n  auto: [1] Tag from Discogs release r${sure} (100% match, ${top.trackCount} tracks)`));
      const releaseId = sure;
      sure = undefined;
      try {
        const done = await withAuto(() => discogs.run({ releaseId }));
        if (done) {
          await log(`${done} (auto)`, 'fixed');
          await rescanAlbum(audit, ctx.reaudit);
          return 'tagged';
        }
      } catch (err) {
        if (err instanceof PromptSignal) throw err;
        if (!(err instanceof BackSignal)) {
          handleRepairError(err);
          await log(`${discogs.label} (auto)`, 'failed', errorText(err));
        }
      }
      continue; // nothing written (a warning declined): the menu, as without --auto
    }
    console.log(
      chalk.cyan(
        known
          ? `\n  [retag] Tagged from Discogs release ${known} — tag from Discogs again?`
          : found
            ? '\n  No Discogs release ID yet — tag from Discogs first:'
            : `\n  No Discogs release ID, and Discogs search found no match for "${audit.layout.artistName} – ${audit.layout.albumFolder}".`,
      ),
    );
    const paste = 'Paste the tracklist (one line per track; artist, album and year from the folder)';
    const { suggestion } = discogs;
    const fixOne = audit.issues.length > 0;
    // One option a line. [1] tags from the suggested release without the release ID prompt;
    // without a suggestion it is shown dimmed and [2] (a typed ID) is the default.
    console.log(
      suggestion
        ? `  [1] Tag from suggested Discogs release ID (suggested: ${suggestion.text})`
        : chalk.dim('  [1] Tag from suggested Discogs release ID (no suggestion)'),
    );
    [
      `[2] ${suggestion ? 'Tag from different Discogs release ID' : 'Enter a Discogs release ID'}`,
      '[d] Deeper search',
      '[s] Skip album',
      '[i] Skip and ignore',
      `[l] List files in ${audit.layout.albumPath}`,
      '[o] Start album over',
      `[p] ${paste}`,
      fixOne ? `[x] Fix the ${audit.issues.length} issue(s) one by one` : '',
      '[q] Quit repair',
    ]
      .filter(Boolean)
      .forEach((line) => console.log(`  ${line}`));
    const fallback = suggestion ? '1' : '2';
    const choice = (await ask(`  Choice [${fallback}]: `)).toLowerCase() || fallback;
    if (choice === 's') {
      await log('skipped album', 'skipped');
      return 'skip';
    }
    if (choice === 'i') throw new IgnoreSignal();
    if (choice === 'x' && fixOne) return 'issues';
    if (choice === 'l') {
      await printFolderTree(audit.layout.albumPath);
      continue;
    }
    // [d]: the artist's Discogs releases ranked by these tracks, the pick tagged as [1] would.
    const picked = ({ '1': suggestion ? 'suggested' : undefined, '2': 'typed', d: 'deeper', p: 'paste' } as const)[
      choice as '1' | '2' | 'd' | 'p'
    ];
    if (!picked) {
      console.log(chalk.dim('  Invalid choice.'));
      continue;
    }

    try {
      const done =
        picked !== 'paste'
          ? await discogs.run({ deeper: picked === 'deeper', suggested: picked === 'suggested' })
          : (await tagFromPaste(audit))
            ? 'Tagged from a pasted tracklist'
            : undefined;
      if (!done) continue; // nothing written (no ID, a warning declined): ask again
      await log(done, 'fixed');
    } catch (err) {
      if (err instanceof BackSignal) continue; // picker Esc → this menu again
      if (err instanceof PromptSignal) throw err;
      handleRepairError(err);
      await log(
        picked === 'paste' ? paste : picked === 'deeper' ? 'Deeper search' : discogs.label,
        'failed',
        errorText(err),
      );
    }
    await rescanAlbum(audit, ctx.reaudit);
    return 'tagged';
  }
}

// ── one pass over an album ───────────────────────────────────────────────────

// State shared by the issue menus of one pass.
interface PassState {
  // An issue is shown once per pass. A fix that leaves it unchanged (or a skip) doesn't
  // bring it back; one whose message changed (e.g. fewer tracks missing tags) is shown again.
  handled: Set<string>;
  // Per-album bulk strategy for name/tag mismatches: the action's index, -1 while unset.
  mismatchBulkIdx: number;
  // The first skip in an album offers to add a bracket to its folder name; once per album.
  auxOffered: boolean;
}

const issueKey = (i: Issue) => `${i.code}|${i.file ?? ''}|${i.message}`;

async function offerSkipAux(layout: AlbumLayout, state: PassState): Promise<void> {
  if (state.auxOffered) return;
  state.auxOffered = true;
  const aux = await askSkipAux(layout);
  if (aux !== undefined) planFolderRename(layout, { aux });
}

async function printAlbumHeader(audit: AlbumAudit, ctx: RepairAlbumContext): Promise<void> {
  const { layout } = audit;
  console.log(chalk.bold(`\n${'─'.repeat(60)}`));
  console.log(
    chalk.bold(`📁 ${albumLocation(layout)}`) +
      chalk.dim(`  (${audit.tracks.length} track${audit.tracks.length !== 1 ? 's' : ''})`),
  );
  if (ctx.scanProgress) console.log(chalk.dim(scanLine(ctx.scanProgress)));
  console.log(chalk.bold('─'.repeat(60)));
  printAlbumTable(audit, await folderFiles(layout.albumPath), await albumQuality(audit.tracks));
  console.log(chalk.dim('  At any prompt: o starts this album over, q quits.'));
}

// "[HIGH] [03 - x.mp3] Missing tags: …": the issue as its menu shows it, and as the end of
// the album lists the ones left.
function issueLine(issue: Issue): string {
  const sevColor =
    issue.severity === 'SEVERE' ? chalk.red.bold : issue.severity === 'HIGH' ? chalk.yellow.bold : chalk.cyan;
  const file = issue.file ? chalk.dim(` [${issue.file}]`) : '';
  return `${sevColor(`[${issue.severity}]`)}${file} ${issue.message}`;
}

function printIssue(issue: Issue): void {
  console.log(`\n  ${issueLine(issue)}`);
}

// After a fix: re-scan the album, or without a re-scan drop the issue when the fix went well.
async function refreshAfterFix(audit: AlbumAudit, fixed: Issue, ok: boolean, ctx: RepairAlbumContext): Promise<void> {
  if (!ctx.reaudit) {
    if (ok) audit.issues = audit.issues.filter((i) => i !== fixed);
    return;
  }
  await rescanAlbum(audit, ctx.reaudit);
}

// The issue menu: the index of the action picked, or skip; undefined for an invalid
// choice. [d] adds a Discogs retag to `actions`, [l] lists the files and asks again.
async function chooseAction(
  audit: AlbumAudit,
  actions: RepairAction[],
  token?: string,
): Promise<number | 'skip' | undefined> {
  // [d] retags the album from a Discogs release whatever the issue (e.g. pick the
  // exact edition with bonus tracks), unless the menu already offers it.
  const offerDiscogs = !!token && !actions.some((a) => a.discogs);
  actions.forEach((a, i) => console.log(`  [${i + 1}] ${a.label}`));
  console.log(
    `  [l] List files${offerDiscogs ? '   [d] Tag from Discogs release' : ''}   [o] Start album over   [s] Skip   [i] Skip and ignore album   [q] Quit repair`,
  );

  let choice: string;
  while (true) {
    choice = await ask('  Choice [1]: ');
    if (choice !== 'l') break;
    const files = await musicFilesIn(audit.layout.albumPath);
    console.log(chalk.dim(`\n  Files in ${audit.layout.albumPath}:`));
    for (const { name } of files) console.log(`    ${name}`);
    console.log();
  }

  if (choice === 's') return 'skip';
  if (choice === 'i') throw new IgnoreSignal();
  if (choice === 'd' && offerDiscogs && token) {
    actions.push(await discogsActionFor(audit, token));
    choice = String(actions.length);
  }
  if (choice === '') choice = '1'; // default to first action

  const picked = parseInt(choice, 10) - 1;
  if (picked >= 0 && picked < actions.length) return picked;
  console.log(chalk.dim('  Invalid choice.'));
  return undefined;
}

// Offers to apply a name/tag mismatch fix to the album's other mismatches. Not for a
// Discogs retag: it covers the whole album at once.
async function offerBulkMismatch(
  issue: Issue,
  audit: AlbumAudit,
  action: RepairAction,
  idx: number,
  state: PassState,
): Promise<void> {
  if (issue.code !== 'NAME_TAG_MISMATCH' || state.mismatchBulkIdx >= 0 || action.discogs) return;
  const hasMore = audit.issues.some(
    (i) => i.code === 'NAME_TAG_MISMATCH' && i !== issue && !state.handled.has(issueKey(i)),
  );
  if (!hasMore) return;
  const applyAll = await ask('  Apply this to all remaining name/tag mismatches in this album? [y/N] ');
  if (applyAll.toLowerCase() === 'y') {
    state.mismatchBulkIdx = idx;
    console.log(chalk.dim(`  → will apply "${action.label}" to remaining mismatches`));
  }
}

interface ActionOutcome {
  result: RepairEvent['result'];
  done?: string | void;
  error?: string;
}

// Runs an action; 'back' when the user pressed Esc in the release picker (menu again).
async function runAction(action: RepairAction): Promise<ActionOutcome | 'back'> {
  try {
    return { result: 'fixed', done: await action.run() };
  } catch (err) {
    if (err instanceof BackSignal) return 'back';
    if (err instanceof PromptSignal) throw err;
    handleRepairError(err);
    return { result: 'failed', error: errorText(err) };
  }
}

// One issue: its menu until an action ran or the issue was skipped.
async function repairIssue(issue: Issue, audit: AlbumAudit, ctx: RepairAlbumContext, state: PassState): Promise<void> {
  const log = (action: string, result: RepairEvent['result'], error?: string) =>
    ctx.logEvent({
      album: albumLocation(audit.layout),
      issue: issue.code,
      severity: issue.severity,
      action,
      result,
      error,
    });

  printIssue(issue);
  const actions = await repairActions(issue, audit, ctx.token);
  if (actions.length === 0) {
    console.log(chalk.dim('  No automated repair available — fix manually.'));
    await log('none', 'no-action');
    return;
  }

  let idx: number | undefined;
  let auto = false;
  if (ctx.auto && actions[0].auto) {
    idx = 0;
    auto = true;
    console.log(chalk.cyan(`  auto: [1] ${actions[0].label}`));
  } else if (issue.code === 'NAME_TAG_MISMATCH' && state.mismatchBulkIdx >= 0 && actions[state.mismatchBulkIdx]) {
    idx = state.mismatchBulkIdx;
    console.log(chalk.dim(`  → bulk strategy: ${actions[idx].label}`));
  }

  while (true) {
    if (idx === undefined) {
      const choice = await chooseAction(audit, actions, ctx.token);
      if (choice === 'skip') {
        await log('skipped', 'skipped');
        await offerSkipAux(audit.layout, state);
        return;
      }
      if (choice === undefined) continue;
      idx = choice;
      await offerBulkMismatch(issue, audit, actions[idx], idx, state);
    }

    const outcome = await runAction(actions[idx]);
    if (outcome === 'back') {
      idx = undefined;
      continue;
    }
    await log(`${outcome.done || actions[idx].label}${auto ? ' (auto)' : ''}`, outcome.result, outcome.error);
    await refreshAfterFix(audit, issue, outcome.result === 'fixed', ctx); // also after a failure: a partial fix may have changed files
    return;
  }
}

// Every issue still present has been shown this pass: skipped, failed or not solved.
// One prompt for both "go on" and "next album"; none when every issue is fixed.
async function askAfterPass(audit: AlbumAudit): Promise<'retry' | 'next'> {
  const left = audit.issues;
  if (left.length === 0) {
    console.log(chalk.green(`\n  ✓ All issues addressed.`));
    return 'next';
  }
  const sevCount = left.filter((i) => i.severity !== 'MODERATE').length;
  console.log(chalk.yellow(`\n  ${left.length} issue(s) not fixed${sevCount ? ` (${sevCount} high/severe)` : ''}:`));
  for (const issue of left) console.log(`    ${issueLine(issue)}`);
  const go = (
    await ask('  [Enter] Next album   [r] Retry   [i] Skip and ignore   [o] Start album over   [q] Quit: ')
  ).toLowerCase();
  if (go === 'r') return 'retry';
  if (go === 'i') throw new IgnoreSignal();
  return 'next';
}

// The Discogs-first step, then the issues until none are left or the user moves on.
async function repairIssues(audit: AlbumAudit, ctx: RepairAlbumContext, state: PassState): Promise<void> {
  const { token, retag = false } = ctx;
  // WAV files first: they become FLAC files, which the rest (Discogs tagging too) works on.
  for (const issue of audit.issues.filter((i) => i.code === 'WAV_FILES')) {
    state.handled.add(issueKey(issue));
    await repairIssue(issue, audit, ctx, state);
  }
  // An album without a release ID (with --retag, every album) opens with Discogs; not
  // one with nothing to tag (WAV files left as they are).
  if (token && ctx.discogsFirst && audit.tracks.length > 0 && (retag || !audit.releaseId)) {
    const step = await discogsFirstStep(audit, token, ctx);
    if (step === 'skip') {
      await offerSkipAux(audit.layout, state);
      return;
    }
  }

  while (true) {
    let issue: Issue | undefined;
    while ((issue = audit.issues.find((i) => !state.handled.has(issueKey(i))))) {
      state.handled.add(issueKey(issue));
      await repairIssue(issue, audit, ctx, state);
    }
    if ((await askAfterPass(audit)) === 'next') return;
    state.handled.clear();
  }
}

// The folder rename the user agreed to, last: nothing after it still points at the old path.
async function applyPendingFolderRename(layout: AlbumLayout, ctx: RepairAlbumContext): Promise<void> {
  const plan = pendingFolderRenames.get(layout);
  if (!plan) return;
  pendingFolderRenames.delete(layout);
  const album = albumLocation(layout);
  let result: RepairEvent['result'] = 'fixed';
  let error: string | undefined;
  let renamedTo: string | undefined;
  try {
    renamedTo = await applyFolderRename(layout, plan);
  } catch (err) {
    if (err instanceof PromptSignal) throw err; // o / q / set aside at the clash question
    handleRepairError(err);
    result = 'failed';
    error = errorText(err);
  }
  const what = plan.artist || plan.album || plan.year ? 'Rename folder(s) to match Discogs' : 'Set folder brackets';
  const action = `${what}${renamedTo ? ` → "${renamedTo}"` : ''}`;
  await ctx.logEvent({ album, issue: 'FOLDER_RENAME', severity: 'MODERATE', action, result, error });
}

// One pass over the album from its opening table: its issues, then any folder rename
// the user agreed to, last. With every issue fixed it goes straight on to the next album.
async function repairAlbumPass(audit: AlbumAudit, ctx: RepairAlbumContext): Promise<'next'> {
  await printAlbumHeader(audit, ctx);
  const state: PassState = { handled: new Set(), mismatchBulkIdx: -1, auxOffered: false };
  await repairIssues(audit, ctx, state);
  await applyPendingFolderRename(audit.layout, ctx);
  return 'next';
}

// ── session summary ──────────────────────────────────────────────────────────

function printSessionSummary(events: RepairEvent[], logPath: string): void {
  const fixed = events.filter((e) => e.result === 'fixed').length;
  const failed = events.filter((e) => e.result === 'failed').length;
  const ignored = events.filter((e) => e.issue === 'IGNORE' && e.result === 'skipped').length;
  const skippedCount = events.filter((e) => e.result === 'skipped').length - ignored;
  console.log(chalk.bold.white('\n══════════════════════════════════════════════════════════'));
  console.log(chalk.bold.white('  REPAIR SESSION SUMMARY'));
  console.log(chalk.bold.white('══════════════════════════════════════════════════════════'));
  console.log(`  ${chalk.green('✓ Fixed  ')} ${fixed}`);
  if (failed) console.log(`  ${chalk.red('✗ Failed ')} ${failed}`);
  if (skippedCount) console.log(`  ${chalk.dim('○ Skipped')} ${skippedCount}`);
  if (ignored) console.log(`  ${chalk.dim('⏭ Ignored')} ${ignored}  ${chalk.dim('(.ignore-music-audit written)')}`);

  if (fixed > 0) {
    // Group fixed actions by label (truncated)
    const groups = new Map<string, number>();
    for (const e of events.filter((e) => e.result === 'fixed')) {
      const key = e.action.length > 55 ? e.action.slice(0, 52) + '…' : e.action;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    console.log(chalk.dim('\n  Actions:'));
    for (const [label, n] of groups) {
      console.log(`    ${chalk.dim('×' + String(n).padStart(2))}  ${label}`);
    }
  }

  if (failed > 0) {
    console.log(chalk.dim('\n  Failures:'));
    for (const e of events.filter((e) => e.result === 'failed')) {
      console.log(`    ${chalk.red('✗')} ${e.album}  [${e.issue}]`);
      if (e.error) console.log(`       ${chalk.dim(e.error.split('\n')[0])}`);
    }
  }

  if (events.length > 0) {
    console.log(chalk.dim(`\n  Log → ${logPath}`));
  }

  console.log(chalk.bold.white('══════════════════════════════════════════════════════════\n'));
}

// ── interactive repair loop ───────────────────────────────────────────────────

export async function runRepair(
  stream: AuditStream,
  token?: string,
  opts?: { retag?: boolean; auto?: boolean; reaudit?: (layout: AlbumLayout) => Promise<AlbumAudit> },
): Promise<void> {
  const retag = opts?.retag ?? false;
  const auto = opts?.auto ?? false;
  resetRepairSession();

  const session = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const logDir = path.join(os.homedir(), '.local', 'share', 'music-audit');
  const logPath = path.join(logDir, `${yyyy}.${mm}.${dd}.${hh}.${min}-repair.log`);
  await fs.mkdir(logDir, { recursive: true });
  const events: RepairEvent[] = [];

  const logEvent = async (e: Omit<RepairEvent, 'ts' | 'session'>) => {
    const event: RepairEvent = { ts: new Date().toISOString(), session, ...e };
    events.push(event);
    try {
      await fs.appendFile(logPath, JSON.stringify(event) + '\n', 'utf8');
    } catch {
      /* non-fatal */
    }
  };

  console.log(chalk.bold.white('\n══════════════════════════════════════════════════════════'));
  console.log(chalk.bold.white(`${retag ? '  RETAG MODE' : '  REPAIR MODE'}${auto ? ' (auto)' : ''}`));
  console.log(chalk.bold.white('══════════════════════════════════════════════════════════'));
  console.log(chalk.dim(`  Scanning in background — albums appear as they're found. Press Ctrl-C to abort.\n`));

  while (true) {
    // Everything found so far is handled: show the scan until it finds the next album.
    const live = stream.waiting ? new LiveProgress('albums scanned…', () => stream.progress).start() : undefined;
    const audit = await stream.next();
    live?.stop();
    if (!audit) break;
    // Another album of the artist may have given the artist folder its cover.jpg since the scan.
    audit.issues = await withoutSolvedCoverIssues(audit);
    // With a token, an album without a release ID is tagged from Discogs first.
    if (audit.issues.length === 0 && !retag && !(token && !audit.releaseId)) continue;
    const ctx = {
      token,
      retag,
      auto,
      discogsFirst: !!token,
      reaudit: opts?.reaudit,
      logEvent,
      scanProgress: stream.progress,
    };
    if ((await repairAlbum(audit, ctx)) === 'quit') break;
  }

  printSessionSummary(events, logPath);
  closeRl();
}
