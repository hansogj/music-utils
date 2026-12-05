import fs from 'node:fs/promises';
import path from 'node:path';

import chalk from 'chalk';

import { isCoverFile } from '../cover.js';

// The album folder's files as `tree` shows them: subfolders (scans/, artwork/) too, each
// file with its size, the cover marked. The opening menu's [l].

// NAS and desktop metadata, hidden as `tree` hides dot files.
const HIDDEN = new Set(['@eadir', 'thumbs.db', 'desktop.ini']);
const isHidden = (name: string) => name.startsWith('.') || HIDDEN.has(name.toLowerCase());
const MAX_DEPTH = 5;

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1024;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

interface Entry {
  name: string;
  dir: boolean;
  size: number;
  cover: boolean;
  children: Entry[];
}

async function readEntries(dir: string, depth: number): Promise<Entry[]> {
  const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const entries = await Promise.all(
    dirents
      .filter((d) => !isHidden(d.name))
      .map(async (d): Promise<Entry> => {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          const children = depth > 0 ? await readEntries(full, depth - 1) : [];
          return { name: d.name, dir: true, size: 0, cover: false, children };
        }
        const size = (await fs.stat(full).catch(() => undefined))?.size ?? 0;
        return { name: d.name, dir: false, size, cover: depth === MAX_DEPTH && isCoverFile(d.name), children: [] };
      }),
  );
  return entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

/** The lines of the listing (no colours but the dimmed sizes), the last one the totals. */
export async function folderTree(dir: string): Promise<string[]> {
  const entries = await readEntries(dir, MAX_DEPTH);
  const totals = { files: 0, dirs: 0, bytes: 0 };
  const rows: { label: string; size?: number }[] = [];
  const walk = (list: Entry[], indent: string) =>
    list.forEach((e, i) => {
      const last = i === list.length - 1;
      const branch = `${indent}${last ? '└── ' : '├── '}`;
      if (e.dir) {
        totals.dirs++;
        rows.push({ label: `${branch}${e.name}/` });
        walk(e.children, `${indent}${last ? '    ' : '│   '}`);
      } else {
        totals.files++;
        totals.bytes += e.size;
        rows.push({ label: `${branch}${e.name}${e.cover ? '  (cover)' : ''}`, size: e.size });
      }
    });
  walk(entries, '');
  const width = Math.max(0, ...rows.map((r) => r.label.length));
  const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  return [
    dir,
    ...rows.map((r) =>
      r.size === undefined ? r.label : `${r.label.padEnd(width)}  ${chalk.dim(formatSize(r.size).padStart(7))}`,
    ),
    chalk.dim(
      [plural(totals.files, 'file'), totals.dirs ? plural(totals.dirs, 'folder') : '', formatSize(totals.bytes)]
        .filter(Boolean)
        .join(', '),
    ),
  ];
}

export async function printFolderTree(dir: string): Promise<void> {
  console.log('');
  (await folderTree(dir)).forEach((line) => console.log(`  ${line}`));
}
