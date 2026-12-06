import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkWavFiles, convertWavsToFlac, flacAux, flacNameOf, listWavFiles } from './wav.js';

const hasFlac = (() => {
  try {
    execFileSync('flac', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// A real 16-bit mono PCM WAV: `samples` frames of a ramp, at 8 kHz.
function wavBytes(samples = 800): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(((i * 97) % 2000) - 1000, i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wav-'));
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const names = async () => (await fs.readdir(dir)).sort();

describe('listWavFiles / checkWavFiles', () => {
  it('lists .wav files of any case, sorted; a missing folder has none', async () => {
    for (const n of ['02 b.WAV', '01 a.wav', 'cover.jpg', '03.flac']) await fs.writeFile(path.join(dir, n), '');
    await fs.mkdir(path.join(dir, 'x.wav'));
    expect(await listWavFiles(dir)).toEqual(['01 a.wav', '02 b.WAV']);
    expect(await listWavFiles(path.join(dir, 'gone'))).toEqual([]);
  });

  it('WAV_FILES only when there are WAV files', () => {
    expect(checkWavFiles([])).toEqual([]);
    expect(checkWavFiles(['a.wav', 'b.wav'])).toEqual([
      expect.objectContaining({
        severity: 'HIGH',
        code: 'WAV_FILES',
        message: "2 WAV file(s): WAV can't hold the tags",
      }),
    ]);
  });
});

describe('flacNameOf / flacAux', () => {
  it('names the FLAC after the WAV', () => {
    expect(flacNameOf('33570057_01_Ork Alarm.WAV')).toBe('33570057_01_Ork Alarm.flac');
  });

  it.each([
    ['[wav]', '[flac]'],
    ['[ WAV ] [bootleg]', '[flac] [bootleg]'],
    ['[bootleg]', undefined],
    ['', undefined],
  ])('%j → %j', (aux, next) => expect(flacAux(aux)).toBe(next));
});

describe('convertWavsToFlac (tool mocked)', () => {
  const calls: string[][] = [];
  // Writes the -o target as flac would; fails on the file named in `failOn`.
  const fakeFlac = (failOn?: string) => async (_cmd: string, args: string[]) => {
    calls.push(args);
    const src = args.at(-1)!;
    if (failOn && src.includes(failOn)) throw new Error(`flac failed on ${failOn}`);
    const o = args.indexOf('-o');
    if (o >= 0) await fs.writeFile(args[o + 1], 'flac');
  };
  beforeEach(async () => {
    calls.length = 0;
    for (const n of ['01 a.wav', '02 b.wav']) await fs.writeFile(path.join(dir, n), 'wav');
  });

  it('encodes with --verify, tests each FLAC, then deletes the WAVs', async () => {
    const seen: string[] = [];
    const made = await convertWavsToFlac(dir, ['01 a.wav', '02 b.wav'], (w, f) => seen.push(`${w}→${f}`), fakeFlac());
    expect(made).toEqual(['01 a.flac', '02 b.flac']);
    expect(seen).toEqual(['01 a.wav→01 a.flac', '02 b.wav→02 b.flac']);
    expect(await names()).toEqual(['01 a.flac', '02 b.flac']);
    expect(calls[0]).toEqual([
      '--best',
      '--verify',
      '--silent',
      '-o',
      path.join(dir, '01 a.flac'),
      path.join(dir, '01 a.wav'),
    ]);
    expect(calls[1]).toEqual(['--test', '--silent', path.join(dir, '01 a.flac')]);
  });

  it('a failure removes the FLACs made so far and keeps every WAV', async () => {
    await expect(convertWavsToFlac(dir, ['01 a.wav', '02 b.wav'], undefined, fakeFlac('02 b'))).rejects.toThrow(
      'flac failed on 02 b',
    );
    expect(await names()).toEqual(['01 a.wav', '02 b.wav']);
  });

  it('a FLAC of the same name there already: nothing is written', async () => {
    await fs.writeFile(path.join(dir, '02 B.flac'), 'mine');
    await expect(convertWavsToFlac(dir, ['01 a.wav', '02 b.wav'], undefined, fakeFlac())).rejects.toThrow(
      'FLAC file(s) there already: 02 b.flac',
    );
    expect(calls).toEqual([]);
    expect(await names()).toEqual(['01 a.wav', '02 B.flac', '02 b.wav']);
  });
});

describe.skipIf(!hasFlac)('convertWavsToFlac (real flac)', () => {
  it('makes FLACs flac -t passes, the WAVs gone', async () => {
    await fs.writeFile(path.join(dir, '01 - Ork Alarm.wav'), wavBytes());
    expect(await convertWavsToFlac(dir, ['01 - Ork Alarm.wav'])).toEqual(['01 - Ork Alarm.flac']);
    expect(await names()).toEqual(['01 - Ork Alarm.flac']);
    expect(() => execFileSync('flac', ['-t', '-s', path.join(dir, '01 - Ork Alarm.flac')])).not.toThrow();
  });

  it('a file flac can not read: the error names it, the WAV stays', async () => {
    await fs.writeFile(path.join(dir, 'broken.wav'), 'not a wav');
    await expect(convertWavsToFlac(dir, ['broken.wav'])).rejects.toThrow(/^flac failed on broken\.wav: /);
    expect(await names()).toEqual(['broken.wav']);
  });
});
