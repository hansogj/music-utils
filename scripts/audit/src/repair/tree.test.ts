import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { folderTree, formatSize } from './tree.js';

describe('formatSize', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [84 * 1024, '84 KB'],
    [6.1 * 1024 * 1024, '6.1 MB'],
    [51.2 * 1024 * 1024, '51 MB'],
    [3 * 1024 ** 4, '3.0 TB'],
    [5000 * 1024 ** 4, '5000 TB'],
  ])('%d → %s', (bytes, text) => expect(formatSize(bytes)).toBe(text));
});

describe('folderTree', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tree-'));
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  const write = async (rel: string, bytes = 1) => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), 'x'.repeat(bytes));
  };

  it('lists files and subfolders as tree does, the cover marked, NAS junk hidden', async () => {
    await write('10 - Ten.mp3', 2048);
    await write('02 - Two.mp3', 1024);
    await write('Folder.JPG', 10);
    await write('info.txt', 5);
    await write('scans/back.jpg', 300);
    await write('scans/cover.jpg', 300); // not the album's cover: not marked
    await write('scans/inner/disc.png', 1);
    await write('@eaDir/cover.jpg@SynoEAStream');
    await write('.DS_Store');
    await write('Thumbs.db');

    const lines = await folderTree(dir);
    expect(lines.map((l) => l.replace(/ +$/, ''))).toEqual([
      dir,
      '├── 02 - Two.mp3          1.0 KB',
      '├── 10 - Ten.mp3          2.0 KB',
      '├── Folder.JPG  (cover)     10 B',
      '├── info.txt                 5 B',
      '└── scans/',
      '    ├── back.jpg           300 B',
      '    ├── cover.jpg          300 B',
      '    └── inner/',
      '        └── disc.png         1 B',
      '7 files, 2 folders, 3.6 KB',
    ]);
  });

  it('an empty or missing folder: just the totals', async () => {
    expect(await folderTree(dir)).toEqual([dir, '0 files, 0 B']);
    expect(await folderTree(path.join(dir, 'gone'))).toEqual([path.join(dir, 'gone'), '0 files, 0 B']);
  });

  it('one file: no plural', async () => {
    await write('a.flac', 3);
    expect((await folderTree(dir)).at(-1)).toBe('1 file, 3 B');
  });
});
