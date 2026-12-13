import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { expandRoots, NoMatchError, rootArgs } from './roots.js';

describe('rootArgs', () => {
  it('reads --root=<p> and --root <p>', () => {
    expect(rootArgs(['--repair', '--root=/m/A'])).toEqual(['/m/A']);
    expect(rootArgs(['--root', '/m/A', '--auto'])).toEqual(['/m/A']);
  });

  it('takes the folders a shell-expanded glob leaves after --root', () => {
    expect(rootArgs(['--root', '/m/M/Magma', '/m/M/Magma [Live]', '--auto'])).toEqual([
      '/m/M/Magma',
      '/m/M/Magma [Live]',
    ]);
    expect(rootArgs(['--root=/m/A', '/m/B'])).toEqual(['/m/A', '/m/B']);
  });

  it('is empty without --root', () => {
    expect(rootArgs(['--repair'])).toEqual([]);
  });
});

describe('expandRoots', () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'roots-'));
    for (const d of ['M/Magma', 'M/Magma [Live]', 'M/Madness', 'M/Magma/1970 Magma', 'N/Nektar']) {
      await fs.mkdir(path.join(tmp, d), { recursive: true });
    }
    await fs.writeFile(path.join(tmp, 'M/Magma.txt'), '');
  });

  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('resolves a plain path against cwd, unchecked', async () => {
    expect(await expandRoots(['M/Magma'], tmp)).toEqual([path.join(tmp, 'M/Magma')]);
    expect(await expandRoots([], tmp)).toEqual([tmp]);
  });

  it('expands a glob to the folders it matches, sorted, files left out', async () => {
    expect(await expandRoots(['M/Mag*'], tmp)).toEqual([path.join(tmp, 'M/Magma'), path.join(tmp, 'M/Magma [Live]')]);
    expect(await expandRoots([path.join(tmp, '*/N*')])).toEqual([path.join(tmp, 'N/Nektar')]);
  });

  it('takes a folder named with brackets as written, not as a glob', async () => {
    expect(await expandRoots(['M/Magma [Live]'], tmp)).toEqual([path.join(tmp, 'M/Magma [Live]')]);
  });

  it('drops duplicates and folders inside another root', async () => {
    expect(await expandRoots(['M/Magma', 'M/Magma/*', 'M/Ma*'], tmp)).toEqual([
      path.join(tmp, 'M/Madness'),
      path.join(tmp, 'M/Magma'),
      path.join(tmp, 'M/Magma [Live]'),
    ]);
  });

  it('throws when a glob matches no folder', async () => {
    await expect(expandRoots(['X/*'], tmp)).rejects.toThrow(NoMatchError);
    await expect(expandRoots(['M/Magma.t*'], tmp)).rejects.toThrow('No folder matches M/Magma.t*');
  });
});
