import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AuditReport, DiscogsSearchResult, Issue, Severity, SkippedFolder } from './types.js';
import { albumLocation, IGNORE_MARKER } from './walk.js';

// Every run saves its report here (YYYY.MM.dd.HH.mm-audit.json), next to the logs;
// `music-audit --view` turns the newest one (or a given file) into an HTML page.
export const RUN_DIR = path.join(os.homedir(), '.local', 'share', 'music-audit');
const HTML_PATH = path.join(os.homedir(), '.cache', 'music-audit', 'report.html');
const SEVERITIES: Severity[] = ['SEVERE', 'HIGH', 'MODERATE'];
const RUN_FILE = /^(\d{4}\.\d{2}\.\d{2}\.\d{2}\.\d{2})-audit\.(json|log)$/;

export function runFilePath(suffix: string, ext: 'log' | 'json', now = new Date(), dir = RUN_DIR): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    two(now.getMonth() + 1),
    two(now.getDate()),
    two(now.getHours()),
    two(now.getMinutes()),
  ];
  return path.join(dir, `${stamp.join('.')}-${suffix}.${ext}`);
}

export async function saveReport(report: AuditReport, file: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(report), 'utf8');
}

// The newest saved report (-audit.json) or audit log (-audit.log), by the time in its
// name; a report and a log of the same minute: the report.
export async function latestReport(dir = RUN_DIR): Promise<string | undefined> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const [newest] = names
    .map((name) => ({ name, m: RUN_FILE.exec(name) }))
    .filter((f): f is { name: string; m: RegExpExecArray } => f.m !== null)
    .sort((a, b) => b.m[1].localeCompare(a.m[1]) || a.m[2].localeCompare(b.m[2]));
  return newest && path.join(dir, newest.name);
}

// ---------------------------------------------------------------------------
// Reading: a saved report (JSON, also --json output) or a JSON Lines audit log
// ---------------------------------------------------------------------------

export interface ViewAlbum {
  location: string;
  trackCount?: number; // not in an audit log
  issues: Issue[];
  discogsResults?: DiscogsSearchResult[];
}

export interface ViewReport {
  root: string;
  date: string;
  beforeRepair: boolean;
  fromLog: boolean;
  albums: ViewAlbum[];
  // Folders with the .ignore-music-audit marker (none in a report or log from before it).
  skipped: Pick<SkippedFolder, 'path' | 'reason'>[];
  summary: {
    albumsScanned: number;
    foldersSkipped?: number;
    tracksScanned?: number;
    albumsWithIssues: number;
    issuesBySeverity: Record<Severity, number>;
  };
}

export async function readReport(file: string): Promise<ViewReport> {
  const text = (await fs.readFile(file, 'utf8')).trim();
  const whole = parseJson(text) as Partial<AuditReport> | undefined;
  if (whole && Array.isArray(whole.audits) && whole.summary) return fromReport(whole as AuditReport);
  return fromLog(text, file);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function fromReport(report: AuditReport): ViewReport {
  return {
    root: report.root,
    date: report.date,
    beforeRepair: report.beforeRepair === true,
    fromLog: false,
    albums: report.audits.map((a) => ({
      location: albumLocation(a.layout),
      trackCount: a.tracks.length,
      issues: a.issues,
      discogsResults: a.discogsResults,
    })),
    skipped: (report.skipped ?? []).map(({ path, reason }) => ({ path, reason })),
    summary: report.summary,
  };
}

interface LogEvent {
  type?: string;
  ts?: string;
  mode?: string;
  root?: string;
  albumPath?: string;
  path?: string;
  reason?: string;
  artistName?: string;
  albumFolder?: string;
  issues?: Issue[];
  albumsScanned?: number;
  foldersSkipped?: number;
  tracksScanned?: number;
  albumsWithIssues?: number;
  issuesBySeverity?: Record<Severity, number>;
}

// A log appended to by several runs (--log=<path>) holds several sessions: the last one.
function fromLog(text: string, file: string): ViewReport {
  const events = text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => parseJson(line) as LogEvent | undefined);
  const start = events.map((e) => e?.type).lastIndexOf('session');
  if (start < 0 || events.includes(undefined)) throw new Error(`Not a music-audit report or audit log: ${file}`);
  const [session, ...rest] = events.slice(start) as LogEvent[];
  const albums = rest
    .filter((e) => e.type === 'album')
    .map((e) => ({
      location: [e.artistName, e.albumFolder].filter(Boolean).join('/') || (e.albumPath ?? ''),
      issues: e.issues ?? [],
    }));
  const skipped = rest.filter((e) => e.type === 'skipped').map((e) => ({ path: e.path ?? '', reason: e.reason ?? '' }));
  const logged = rest.find((e) => e.type === 'summary');
  const count = (sev: Severity) => albums.reduce((n, a) => n + a.issues.filter((i) => i.severity === sev).length, 0);
  return {
    root: session.root ?? '',
    date: (session.ts ?? '').slice(0, 10),
    beforeRepair: session.mode !== undefined && session.mode !== 'audit',
    fromLog: true,
    albums,
    skipped,
    summary: {
      albumsScanned: logged?.albumsScanned ?? albums.length,
      foldersSkipped: logged?.foldersSkipped ?? skipped.length,
      tracksScanned: logged?.tracksScanned,
      albumsWithIssues: logged?.albumsWithIssues ?? albums.filter((a) => a.issues.length > 0).length,
      issuesBySeverity: logged?.issuesBySeverity ?? {
        SEVERE: count('SEVERE'),
        HIGH: count('HIGH'),
        MODERATE: count('MODERATE'),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderIssue(issue: Issue): string {
  const cls = issue.severity.toLowerCase();
  const file = issue.file ? `<span class="file">[${esc(issue.file)}]</span> ` : '';
  const suggestion = issue.suggestion ? `<div class="suggestion">→ ${esc(issue.suggestion)}</div>` : '';
  return `<div class="issue ${cls}"><span class="badge">${issue.severity}</span> ${file}${esc(issue.message)}${suggestion}</div>`;
}

function renderDiscogs(results: DiscogsSearchResult[]): string {
  const items = results
    .map((r) => {
      const yr = r.year ? ` (${r.year})` : '';
      const genres = [...(r.genre ?? []), ...(r.style ?? [])].slice(0, 3).join(', ');
      const genreSpan = genres ? ` <span class="genre">${esc(genres)}</span>` : '';
      const master = r.masterUrl ? ` · <a href="${esc(r.masterUrl)}" target="_blank" rel="noopener">master</a>` : '';
      return `<li><a href="${esc(r.releaseUrl)}" target="_blank" rel="noopener">[${r.id}] ${esc(r.title)}${esc(yr)}</a>${master}${genreSpan}</li>`;
    })
    .join('');
  return `<div class="discogs"><strong>Discogs suggestions</strong><ul>${items}</ul></div>`;
}

function renderAlbum({ location, trackCount, issues, discogsResults }: ViewAlbum): string {
  const tc =
    trackCount === undefined ? '' : `<span class="tc">${trackCount} track${trackCount !== 1 ? 's' : ''}</span>`;
  return `
    <div class="album">
      <div class="album-header">
        <span class="loc">${esc(location)}</span>
        ${tc}
      </div>
      ${issues.map(renderIssue).join('')}
      ${discogsResults?.length ? renderDiscogs(discogsResults) : ''}
    </div>`;
}

function renderSection(severity: Severity, albums: ViewAlbum[]): string {
  const matching = albums.filter((a) => a.issues.some((i) => i.severity === severity));
  if (matching.length === 0) return '';
  const count = matching.reduce((n, a) => n + a.issues.filter((i) => i.severity === severity).length, 0);
  return `
    <section class="${severity.toLowerCase()}">
      <h2>${severity} — ${count} issue(s) in ${matching.length} album(s)</h2>
      ${matching.map(renderAlbum).join('')}
    </section>`;
}

function renderSkipped({ root, skipped }: ViewReport): string {
  if (skipped.length === 0) return '';
  const rows = skipped
    .map((s) => {
      const reason = s.reason ? ` <span class="reason">· ${esc(s.reason)}</span>` : '';
      return `<li>${esc(path.relative(root, s.path) || s.path)}${reason}</li>`;
    })
    .join('');
  return `
    <section class="skipped">
      <h2>SKIPPED (${IGNORE_MARKER}) — ${skipped.length} folder(s)</h2>
      <ul>${rows}</ul>
    </section>`;
}

export function buildHtml(report: ViewReport, source?: string): string {
  const { summary } = report;
  const { SEVERE, HIGH, MODERATE } = summary.issuesBySeverity;
  const clean = SEVERE + HIGH + MODERATE === 0;
  const tracks = summary.tracksScanned === undefined ? '' : ` · ${summary.tracksScanned} tracks`;
  const foldersSkipped = summary.foldersSkipped ? ` · ${summary.foldersSkipped} skipped` : '';
  const notes = [
    report.beforeRepair
      ? '<div class="note">Before repair: the scan of a repair run, as the albums were before any fix.</div>'
      : '',
    report.fromLog ? '<div class="note">From an audit log: no track counts, suggestions or Discogs hits.</div>' : '',
  ].join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Music Audit${report.beforeRepair ? ' (before repair)' : ''} — ${esc(report.date)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:monospace;font-size:14px;background:#0d1117;color:#e6edf3;padding:2rem}
h1{font-size:1.1rem;color:#fff;margin-bottom:.4rem}
h1 .tag{font-size:.8rem;color:#000;background:#d29922;padding:.1rem .45rem;border-radius:3px;margin-left:.5rem;vertical-align:middle}
.meta{color:#8b949e;margin-bottom:1rem;line-height:1.6}
.note{color:#d29922;margin-bottom:.5rem}
.counts{display:flex;gap:.75rem;margin:1rem 0 2rem;flex-wrap:wrap}
.counts span{padding:.2rem .65rem;border-radius:4px;font-weight:bold;font-size:.8rem}
.counts .severe{background:#3d1f1f;color:#f85149}
.counts .high{background:#2d2206;color:#d29922}
.counts .moderate{background:#0d2136;color:#58a6ff}
section{margin-bottom:2.5rem}
section h2{font-size:.95rem;padding:.4rem 0;border-bottom:1px solid;margin-bottom:1rem}
section.severe h2{color:#f85149;border-color:#f85149}
section.high h2{color:#d29922;border-color:#d29922}
section.moderate h2{color:#58a6ff;border-color:#58a6ff}
.album{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:1rem;margin-bottom:.75rem}
.album-header{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:.6rem}
.loc{font-weight:bold}
.tc{color:#8b949e;font-size:.8rem}
.issue{margin:.35rem 0;padding:.35rem .7rem;border-left:3px solid;border-radius:0 4px 4px 0;line-height:1.5}
.issue.severe{border-color:#f85149;background:#1a0b0b}
.issue.high{border-color:#d29922;background:#1a1100}
.issue.moderate{border-color:#58a6ff;background:#0a1628}
.badge{font-size:.7rem;font-weight:bold;padding:.1rem .35rem;border-radius:3px;margin-right:.4rem;vertical-align:middle}
.severe .badge{background:#f85149;color:#000}
.high .badge{background:#d29922;color:#000}
.moderate .badge{background:#58a6ff;color:#000}
.file{color:#8b949e;margin-right:.3rem}
.suggestion{color:#3fb950;margin-top:.2rem;padding-left:1.2rem;font-size:.85rem}
.discogs{margin-top:.75rem;padding:.6rem .9rem;background:#0d1117;border-radius:4px}
.discogs strong{color:#8b949e;display:block;margin-bottom:.35rem;font-size:.8rem;text-transform:uppercase;letter-spacing:.05em}
.discogs ul{list-style:none}
.discogs li{padding:.2rem 0}
.discogs a{color:#58a6ff;text-decoration:none}
.discogs a:hover{text-decoration:underline}
.genre{color:#8b949e;font-size:.8rem;margin-left:.4rem}
.clean{color:#3fb950;margin-top:1.5rem;font-size:1rem}
section.skipped h2{color:#8b949e;border-color:#30363d}
section.skipped ul{list-style:none;line-height:1.6}
.reason{color:#8b949e}
</style>
</head>
<body>
<h1>Music Library Audit${report.beforeRepair ? '<span class="tag">before repair</span>' : ''}</h1>
<div class="meta">
  Root: ${esc(report.root)}<br>
  Date: ${esc(report.date)}<br>
  ${source ? `Report: ${esc(source)}<br>` : ''}
  ${summary.albumsScanned} albums${tracks} · ${summary.albumsWithIssues} with issues${foldersSkipped}
</div>
${notes}
<div class="counts">
  <span class="severe">${SEVERE} severe</span>
  <span class="high">${HIGH} high</span>
  <span class="moderate">${MODERATE} moderate</span>
</div>
${SEVERITIES.map((sev) => renderSection(sev, report.albums)).join('')}
${renderSkipped(report)}
${clean ? '<p class="clean">✓ No issues found — library looks clean!</p>' : ''}
</body>
</html>`;
}

// `music-audit --view [file]`: the page is written to ~/.cache/music-audit/report.html
// and opened in the browser (no server).
export async function viewReport(
  file: string | undefined,
  { dir = RUN_DIR, htmlPath = HTML_PATH, open = openInBrowser } = {},
): Promise<{ source: string; htmlPath: string }> {
  const source = file ? path.resolve(file) : await latestReport(dir);
  if (!source) throw new Error(`No saved report in ${dir}: run music-audit first, or give a file`);
  const html = buildHtml(await readReport(source), source);
  await fs.mkdir(path.dirname(htmlPath), { recursive: true });
  await fs.writeFile(htmlPath, html, 'utf8');
  open(htmlPath);
  return { source, htmlPath };
}

function openInBrowser(file: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(cmd, [file], () => {});
}
