import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';

import { envFlag, loadEnv } from './env.js';
loadEnv();

import { auditAlbum } from './audit-album.js';
import { AuditLogger } from './logger.js';
import { LiveProgress } from './progress.js';
import { AuditStream, runRepair } from './repair.js';
import { printReport } from './report.js';
import { expandRoots, NoMatchError, rootArgs } from './roots.js';
import type { AlbumAudit, AlbumLayout, AuditReport, Severity, SkippedFolder } from './types.js';
import { auditVersion } from './version.js';
import { runFilePath, saveReport, viewReport } from './view.js';
import { IGNORE_MARKER, walkLibrary } from './walk.js';

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

function getArg(args: string[], flag: string): string | undefined {
  // --flag=value form
  const eqHit = args.find((a) => a.startsWith(`--${flag}=`));
  if (eqHit) return eqHit.slice(`--${flag}=`.length);
  // --flag value form (next token that isn't itself a flag)
  const idx = args.indexOf(`--${flag}`);
  if (idx >= 0 && idx + 1 < args.length && !args[idx + 1].startsWith('-')) {
    return args[idx + 1];
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(`--${flag}`);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

function buildSummary(audits: AlbumAudit[], skipped: SkippedFolder[]): AuditReport['summary'] {
  const count = (sev: Severity) => audits.reduce((n, a) => n + a.issues.filter((i) => i.severity === sev).length, 0);
  return {
    albumsScanned: audits.length,
    foldersSkipped: skipped.length,
    tracksScanned: audits.reduce((n, a) => n + a.tracks.length, 0),
    albumsWithIssues: audits.filter((a) => a.issues.length > 0).length,
    issuesBySeverity: { SEVERE: count('SEVERE'), HIGH: count('HIGH'), MODERATE: count('MODERATE') },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const TOKEN_HELP = `
Discogs needs a personal access token. Make one at https://www.discogs.com/settings/developers
("Generate new token"), then either:
  - add  DISCOGS_TOKEN=<token>  to ~/.config/music-utils/.env  (read on every run), or
  - export DISCOGS_TOKEN=<token>, or
  - pass --token <token>.
`;

// No Discogs token: go on offline (no Discogs), or quit. Asked on stderr, so --json output
// stays clean; a run without a terminal to ask on goes on offline.
async function goOffline(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    process.stderr.write('No DISCOGS_TOKEN — running offline (no Discogs).\n');
    return true;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question('No Discogs token found. [c] Continue offline (no Discogs)   [q] Quit: ');
    return answer.trim().toLowerCase() === 'c';
  } finally {
    rl.close();
  }
}

// Every run saves its report (a repair run's: the scan, before any fix) for --view.
// Returns the line to print: a repair run prints it after the prompts, not between them.
async function saveRunReport(report: AuditReport): Promise<string> {
  const file = runFilePath('audit', 'json');
  try {
    await saveReport(report, file);
    return `Report saved: ${file}  (music-audit --view opens it)\n`;
  } catch (err) {
    return `Report not saved (${err instanceof Error ? err.message : err})\n`;
  }
}

function runReport(root: string, audits: AlbumAudit[], skipped: SkippedFolder[], beforeRepair: boolean): AuditReport {
  return {
    root,
    date: new Date().toISOString().slice(0, 10),
    ...(beforeRepair ? { beforeRepair } : {}),
    audits,
    skipped,
    summary: buildSummary(audits, skipped),
  };
}

async function main() {
  // pnpm run audit -- --root ... injects a bare '--' into argv; strip it
  const args = process.argv.slice(2).filter((a) => a !== '--');

  if (hasFlag(args, 'version') || args.includes('-v')) {
    console.log(`music-audit ${auditVersion()}`);
    return;
  }

  if (hasFlag(args, 'help') || args.includes('-h')) {
    console.log(`music-audit ${auditVersion()}

Usage: music-audit [options]
       pnpm --filter @hansogj/music-audit run audit -- [options]

Options:
  --root=<path>       Root of music library (default: cwd). May be a glob, quoted or not:
                      --root '/music/M/Magma*' or --root /music/*/Magma* (every folder it
                      matches); also several paths: --root /music/A /music/B
  --token=<token>     Discogs personal access token (or set DISCOGS_TOKEN env var,
                      or add DISCOGS_TOKEN=... to ~/.config/music-utils/.env).
                      Without one you are asked whether to go on offline (no Discogs);
                      a run that can't ask (no terminal) goes on offline
  --check-years       Check that albums tagged with a Discogs release ID use the original
                      (master) year, not a reissue's. Sends every tagged release ID to
                      Discogs (cached after the first run). Default: off, or on when
                      MUSIC_AUDIT_CHECK_YEARS=true is set in ~/.config/music-utils/.env
  --no-check-years    Turn the year check off for this run, overriding the .env setting
  --no-covers         Skip the cover checks (cover.jpg in album and artist folders, and
                      whether it is the Discogs release's or master's cover)
  --repair            Interactive repair mode. An album without a Discogs release ID is tagged
                      from Discogs first (or a pasted tracklist), then its issues one by one
  --retag             Like --repair, and every album is offered a new Discogs tagging, also
                      one tagged from a release already (that release ID suggested)
  --auto              Like --repair, and the sure choices are taken unasked: an album whose
                      top Discogs hit is a 100% match with as many tracks (not a disc folder)
                      is tagged with every prompt's default; the Discogs cover is set
  --view [<file>]     Open a saved report in the browser, without scanning: the newest in
                      ~/.local/share/music-audit/, or <file> (a saved report, --json output
                      or a --log audit log). Every run saves its report there
                      (YYYY.MM.dd.HH.mm-audit.json); a repair run's is marked "before repair"
  --json              Output raw JSON instead of formatted report (incompatible with --repair)
  --log[=<path>]      Append structured JSON Lines audit log (default: ~/.local/share/music-audit/YYYY.MM.dd.HH.mm-audit.log)

Report mode (no --repair/--retag) only reads; it never writes to the library.

A folder holding a file named ${IGNORE_MARKER} is skipped in every mode, with everything
below it (also when --root is inside it); the file's first line is the reason the report
shows. Repair's [i] Skip and ignore writes one. Delete it to audit the folder again.
  --help, -h          Show this help
  --version, -v       Show the version: the commit this checkout runs, its branch and date

Examples:
  # Audit only (no Discogs):
  DISCOGS_TOKEN= pnpm audit -- --root=../../packages/music-utils/test-data/raw

  # Audit with Discogs suggestions:
  music-audit --root ~/Music --token YOUR_TOKEN

  # Interactive repair (run as sudo if files are root-owned):
  sudo $(which pnpm) --filter @hansogj/music-audit run audit -- --repair --root /mnt/music --token YOUR_TOKEN
`);
    return;
  }

  if (hasFlag(args, 'view') || args.some((a) => a.startsWith('--view='))) {
    const { source, htmlPath } = await viewReport(getArg(args, 'view'));
    process.stderr.write(`Report: ${source}\nOpened: ${htmlPath}\n`);
    return;
  }

  const roots = await expandRoots(rootArgs(args)).catch((err: unknown) => {
    if (!(err instanceof NoMatchError)) throw err;
    console.error(err.message);
    process.exit(1);
  });
  const root = roots.join(', ');
  const token = getArg(args, 'token') || process.env['DISCOGS_TOKEN'] || undefined;
  const skipDiscogs = !token;
  const retagMode = hasFlag(args, 'retag');
  const autoMode = hasFlag(args, 'auto');
  const repairMode = hasFlag(args, 'repair') || retagMode || autoMode;
  const jsonOutput = hasFlag(args, 'json') && !repairMode;
  const checkYears =
    !hasFlag(args, 'no-check-years') && (hasFlag(args, 'check-years') || envFlag('MUSIC_AUDIT_CHECK_YEARS'));
  const logPath = getArg(args, 'log') ?? (hasFlag(args, 'log') ? runFilePath('audit', 'log') : undefined);
  const logger = logPath ? new AuditLogger(logPath) : undefined;

  for (const r of roots) {
    try {
      await fs.access(r);
    } catch {
      console.error(`Root directory not found: ${r}`);
      process.exit(1);
    }
  }

  if (!token && !(await goOffline())) {
    process.stderr.write(TOKEN_HELP);
    process.exit(1);
  }

  if (checkYears && skipDiscogs) {
    process.stderr.write('Year check skipped — it needs Discogs (no token).\n');
  }

  process.stderr.write(`Scanning ${root} ...\n`);

  const mode = retagMode ? 'retag' : repairMode ? 'repair' : 'audit';
  const checkCovers = !hasFlag(args, 'no-covers');
  const auditOpts = { token, skipDiscogs, searchAlways: retagMode, checkYears, checkCovers };
  // Repair tags an album without a release ID from Discogs first: search for it too.
  // …and keeps one cover file per album folder (cover.jpg) before checking it.
  const repairOpts = { ...auditOpts, searchUntagged: true, tidyCovers: true };
  await logger?.logSession(mode, root);

  const layouts: AlbumLayout[] = [];
  const skipped: SkippedFolder[] = [];
  let rootsLeft = 0;
  for (const r of roots) {
    const walk = await walkLibrary(r);
    for (const s of walk.skipped.filter((s) => !skipped.some((k) => k.path === s.path))) {
      skipped.push(s);
      await logger?.logSkipped(s);
    }
    // --root inside a marked folder: nothing to do there (JSON output still gets its report).
    const rootSkipped = walk.skipped.find((s) => !path.relative(s.path, r).startsWith('..'));
    if (rootSkipped && !jsonOutput) {
      process.stderr.write(`skipped: ${rootSkipped.path}: ${rootSkipped.reason || `(${IGNORE_MARKER})`}\n`);
      continue;
    }
    rootsLeft++;
    layouts.push(...walk.layouts);
  }
  const skippedNote = skipped.length > 0 ? `, ${skipped.length} folder(s) skipped (${IGNORE_MARKER})` : '';
  if (rootsLeft === 0) {
    await logger?.logSummary(buildSummary([], skipped));
    return;
  }

  if (repairMode) {
    process.stderr.write(`Found ${layouts.length} album(s)${skippedNote} — scanning in background.\n`);
    // Stream mode: scan in background while user interacts with found albums.
    const stream = new AuditStream(layouts.length);
    const allAudits: AlbumAudit[] = [];

    const scanTask = (async () => {
      for (const layout of layouts) {
        const audit = await auditAlbum(layout, { ...repairOpts, writeInfo: true });
        allAudits.push(audit);
        stream.scanned();
        await logger?.logAlbum(audit);
        if (retagMode || audit.issues.length > 0 || (token && !audit.releaseId)) stream.push(audit);
      }
      stream.close();
      return saveRunReport(runReport(root, allAudits, skipped, true));
    })();

    // After each fix the album is scanned again (no new Discogs search) so later issues
    // reflect the files as they are now, not as they were before the fix.
    const reaudit = (layout: AlbumLayout) => auditAlbum(layout, { ...repairOpts, search: false });
    await runRepair(stream, token, { retag: retagMode, auto: autoMode, reaudit });
    process.stderr.write(await scanTask); // ensure scan finishes (may already be done)

    const summary = buildSummary(allAudits, skipped);
    await logger?.logSummary(summary);
  } else {
    const total = layouts.length;
    const audits: AlbumAudit[] = [];
    const live = new LiveProgress('albums', () => ({ done: audits.length, total })).start();
    for (const layout of layouts) {
      const audit = await auditAlbum(layout, auditOpts);
      audits.push(audit);
      await logger?.logAlbum(audit);
    }
    live.stop();
    const issues = audits.reduce((s, a) => s + a.issues.length, 0);
    process.stderr.write(`  ✓  ${total} album(s) scanned${skippedNote} — ${issues} issue(s) found\n`);

    const report = runReport(root, audits, skipped, false);
    await logger?.logSummary(report.summary);
    process.stderr.write(await saveRunReport(report));

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }
  }
}

main().catch((err) => {
  console.error('Fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
