import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AlbumAudit, AuditReport } from './types.js';
import { buildHtml, latestReport, readReport, runFilePath, saveReport, viewReport } from './view.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'music-audit-view-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const album: AlbumAudit = {
  layout: { letterDir: 'Z', artistName: 'ZAO', albumFolder: '1976 Kawana', albumPath: '/m/Z/ZAO/1976 Kawana' },
  tracks: [{} as AlbumAudit['tracks'][number], {} as AlbumAudit['tracks'][number]],
  issues: [
    { severity: 'HIGH', code: 'MISSING_TAGS', file: '01 - <Kawana>.flac', message: 'DATE missing', suggestion: 'Tag' },
    { severity: 'MODERATE', code: 'MISSING_COVER', message: 'No cover.jpg' },
  ],
  discogsResults: [
    {
      id: 123,
      title: 'ZAO - Kawana',
      year: '1976',
      genre: ['Jazz'],
      style: ['Fusion'],
      releaseUrl: 'https://www.discogs.com/release/123',
      masterUrl: 'https://www.discogs.com/master/9',
    } as NonNullable<AlbumAudit['discogsResults']>[number],
  ],
};

const report = (extra: Partial<AuditReport> = {}): AuditReport => ({
  root: '/m',
  date: '2026-12-02',
  audits: [album],
  skipped: [],
  summary: {
    albumsScanned: 1,
    foldersSkipped: 0,
    tracksScanned: 2,
    albumsWithIssues: 1,
    issuesBySeverity: { SEVERE: 0, HIGH: 1, MODERATE: 1 },
  },
  ...extra,
});

const write = async (name: string, text: string) => {
  const file = path.join(dir, name);
  await fs.writeFile(file, text, 'utf8');
  return file;
};

describe('runFilePath', () => {
  it('names a run file by its minute', () => {
    const at = new Date(2026, 0, 5, 7, 3);
    expect(runFilePath('audit', 'json', at, '/x')).toBe('/x/2026.01.05.07.03-audit.json');
    expect(runFilePath('audit', 'log', at, '/x')).toBe('/x/2026.01.05.07.03-audit.log');
  });
});

describe('latestReport', () => {
  it('picks the newest report or log by the time in its name, a report before a log of the same minute', async () => {
    await write('2026.12.01.10.00-audit.json', '{}');
    await write('2026.12.02.09.00-audit.log', '');
    await write('2026.12.02.09.00-audit.json', '{}');
    await write('2026.12.03.09.00-repair.log', '');
    await write('notes.txt', '');
    expect(await latestReport(dir)).toBe(path.join(dir, '2026.12.02.09.00-audit.json'));
  });

  it('finds an old log when there is no report', async () => {
    await write('2026.11.01.10.00-audit.log', '');
    expect(await latestReport(dir)).toBe(path.join(dir, '2026.11.01.10.00-audit.log'));
  });

  it('is undefined for an empty or missing folder', async () => {
    expect(await latestReport(dir)).toBeUndefined();
    expect(await latestReport(path.join(dir, 'nope'))).toBeUndefined();
  });
});

describe('readReport', () => {
  it('reads a saved report', async () => {
    const file = path.join(dir, 'sub', 'r.json');
    await saveReport(report(), file);
    const view = await readReport(file);
    expect(view).toMatchObject({ root: '/m', date: '2026-12-02', beforeRepair: false, fromLog: false });
    expect(view.albums).toEqual([
      { location: 'Z/ZAO/1976 Kawana', trackCount: 2, issues: album.issues, discogsResults: album.discogsResults },
    ]);
    expect(view.summary.tracksScanned).toBe(2);
    expect(view.skipped).toEqual([]);
  });

  it('reads the skipped folders, and none from a report made before them', async () => {
    const skipped = [{ path: '/m/S/Smiley', skipped: true as const, reason: 'smiley cover' }];
    const view = await readReport(await write('s.json', JSON.stringify(report({ skipped }))));
    expect(view.skipped).toEqual([{ path: '/m/S/Smiley', reason: 'smiley cover' }]);
    const { skipped: _, ...old } = report();
    expect((await readReport(await write('old.json', JSON.stringify(old)))).skipped).toEqual([]);
  });

  it('reads --json output (pretty-printed) and a repair run’s report', async () => {
    const file = await write('r.json', JSON.stringify(report({ beforeRepair: true }), null, 2));
    expect((await readReport(file)).beforeRepair).toBe(true);
  });

  it('reads the last session of an audit log', async () => {
    const lines = [
      { type: 'session', ts: '2026-11-01T10:00:00Z', mode: 'audit', root: '/old' },
      { type: 'album', artistName: 'Old', albumFolder: 'x', issues: [] },
      { type: 'session', ts: '2026-11-02T10:00:00Z', mode: 'repair', root: '/m' },
      { type: 'album', albumPath: '/m/A/B', artistName: 'ZAO', albumFolder: '1976 Kawana', issues: album.issues },
      { type: 'album', albumPath: '/m/C/D', artistName: 'C', albumFolder: 'D', issues: [] },
      { type: 'skipped', path: '/m/S/Smiley', reason: 'smiley cover' },
      {
        type: 'summary',
        albumsScanned: 2,
        foldersSkipped: 1,
        tracksScanned: 14,
        albumsWithIssues: 1,
        issuesBySeverity: { SEVERE: 0, HIGH: 1, MODERATE: 1 },
      },
    ];
    const file = await write('a.log', lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const view = await readReport(file);
    expect(view).toMatchObject({ root: '/m', date: '2026-11-02', beforeRepair: true, fromLog: true });
    expect(view.albums.map((a) => a.location)).toEqual(['ZAO/1976 Kawana', 'C/D']);
    expect(view.albums[0].trackCount).toBeUndefined();
    expect(view.skipped).toEqual([{ path: '/m/S/Smiley', reason: 'smiley cover' }]);
    expect(view.summary).toEqual({
      albumsScanned: 2,
      foldersSkipped: 1,
      tracksScanned: 14,
      albumsWithIssues: 1,
      issuesBySeverity: { SEVERE: 0, HIGH: 1, MODERATE: 1 },
    });
  });

  it('counts a log that ended without a summary (a crash) from its albums', async () => {
    const lines = [
      { type: 'session', ts: '2026-11-02T10:00:00Z', mode: 'audit', root: '/m' },
      { type: 'album', albumPath: '/m/x', issues: album.issues },
    ];
    const view = await readReport(await write('a.log', lines.map((l) => JSON.stringify(l)).join('\n')));
    expect(view.beforeRepair).toBe(false);
    expect(view.albums[0].location).toBe('/m/x');
    expect(view.summary).toEqual({
      albumsScanned: 1,
      foldersSkipped: 0,
      tracksScanned: undefined,
      albumsWithIssues: 1,
      issuesBySeverity: { SEVERE: 0, HIGH: 1, MODERATE: 1 },
    });
  });

  it('refuses a file that is neither', async () => {
    await expect(readReport(await write('x.txt', 'hello'))).rejects.toThrow('Not a music-audit report or audit log');
    await expect(readReport(await write('y.json', '{"a":1}'))).rejects.toThrow('Not a music-audit report');
  });
});

describe('buildHtml', () => {
  it('renders the albums by severity, escaped, with suggestions and Discogs hits', async () => {
    const html = buildHtml(await readReport(await write('r.json', JSON.stringify(report()))), '/r.json');
    expect(html).toContain('HIGH — 1 issue(s) in 1 album(s)');
    expect(html).toContain('MODERATE — 1 issue(s) in 1 album(s)');
    expect(html).not.toContain('SEVERE —');
    expect(html).toContain('[01 - &lt;Kawana&gt;.flac]');
    expect(html).toContain('→ Tag');
    expect(html).toContain('2 tracks');
    expect(html).toContain('[123] ZAO - Kawana (1976)');
    expect(html).toContain('Jazz, Fusion');
    expect(html).toContain('Report: /r.json');
    expect(html).toContain('1 albums · 2 tracks · 1 with issues');
    expect(html).not.toContain('before repair');
    expect(html).not.toContain('SKIPPED');
  });

  it('lists the skipped folders below the issues', () => {
    const html = buildHtml({
      root: '/m',
      date: 'd',
      beforeRepair: false,
      fromLog: false,
      albums: [],
      skipped: [
        { path: '/m/S/Smiley', reason: 'smiley <cover>' },
        { path: '/elsewhere', reason: '' },
      ],
      summary: {
        albumsScanned: 0,
        foldersSkipped: 2,
        albumsWithIssues: 0,
        issuesBySeverity: { SEVERE: 0, HIGH: 0, MODERATE: 0 },
      },
    });
    expect(html).toContain('SKIPPED (.ignore-music-audit) — 2 folder(s)');
    expect(html).toContain('<li>S/Smiley <span class="reason">· smiley &lt;cover&gt;</span></li>');
    expect(html).toContain('<li>../elsewhere</li>');
    expect(html).toContain('0 with issues · 2 skipped');
  });

  it('marks a repair run’s report and one from a log', () => {
    const html = buildHtml({
      root: '/m',
      date: '2026-12-02',
      beforeRepair: true,
      fromLog: true,
      skipped: [],
      albums: [{ location: 'A/B', trackCount: 1, issues: [{ severity: 'SEVERE', code: 'X', message: 'bad' }] }],
      summary: { albumsScanned: 1, albumsWithIssues: 1, issuesBySeverity: { SEVERE: 1, HIGH: 0, MODERATE: 0 } },
    });
    expect(html).toContain('<title>Music Audit (before repair)');
    expect(html).toContain('<span class="tag">before repair</span>');
    expect(html).toContain('From an audit log');
    expect(html).toContain('1 track</span>');
    expect(html).toContain('1 albums · 1 with issues');
  });

  it('says a clean library is clean', () => {
    const html = buildHtml({
      root: '/m',
      date: 'd',
      beforeRepair: false,
      fromLog: false,
      albums: [],
      skipped: [],
      summary: { albumsScanned: 0, albumsWithIssues: 0, issuesBySeverity: { SEVERE: 0, HIGH: 0, MODERATE: 0 } },
    });
    expect(html).toContain('No issues found');
  });
});

describe('viewReport', () => {
  it('writes the newest report as HTML and opens it', async () => {
    const source = path.join(dir, '2026.12.02.09.00-audit.json');
    await saveReport(report(), source);
    const htmlPath = path.join(dir, 'cache', 'report.html');
    const open = vi.fn();
    expect(await viewReport(undefined, { dir, htmlPath, open })).toEqual({ source, htmlPath });
    expect(open).toHaveBeenCalledWith(htmlPath);
    expect(await fs.readFile(htmlPath, 'utf8')).toContain('ZAO/1976 Kawana');
  });

  it('opens a given file', async () => {
    const source = path.join(dir, 'mine.json');
    await saveReport(report(), source);
    const open = vi.fn();
    const htmlPath = path.join(dir, 'report.html');
    expect((await viewReport(source, { dir: path.join(dir, 'none'), htmlPath, open })).source).toBe(source);
  });

  it('says there is nothing to open', async () => {
    await expect(viewReport(undefined, { dir, open: vi.fn() })).rejects.toThrow('No saved report');
  });
});
