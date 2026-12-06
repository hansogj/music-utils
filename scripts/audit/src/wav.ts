import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { Issue } from './types.js';

// WAV files can't hold the tags music-audit writes (RIFF INFO has no album artist, disc or
// Discogs IDs; few players read an ID3 chunk), so repair converts them to FLAC: lossless,
// the audio checked against the WAV by flac itself, and then tagged as any other album.

const WAV = /\.wav$/i;

/** The folder's .wav files, sorted. */
export async function listWavFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && WAV.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

export const flacNameOf = (wav: string): string => wav.replace(WAV, '.flac');

/** WAV_FILES: the album folder holds .wav files, which can't be tagged. */
export function checkWavFiles(wavs: string[]): Issue[] {
  if (wavs.length === 0) return [];
  return [
    {
      severity: 'HIGH',
      code: 'WAV_FILES',
      message: `${wavs.length} WAV file(s): WAV can't hold the tags`,
      suggestion: 'Repair converts them to FLAC (lossless, verified), then tags them',
    },
  ];
}

/** "[wav]" in a folder's brackets → "[flac]"; undefined when there is none. */
export function flacAux(aux: string): string | undefined {
  const next = aux.replace(/\[\s*wav\s*\]/gi, '[flac]');
  return next !== aux ? next : undefined;
}

type Run = (cmd: string, args: string[]) => Promise<unknown>;
const execFile_ = promisify(execFile);
const runTool: Run = async (cmd, args) => {
  try {
    return await execFile_(cmd, args);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; code?: number | string };
    const why = e.stderr?.trim().split('\n').at(-1) || (typeof e.code === 'number' ? `exit code ${e.code}` : e.code);
    throw new Error(`${cmd} failed on ${path.basename(args.at(-1) ?? '')}: ${why || e.message}`, { cause: err });
  }
};

/**
 * Converts the album's WAV files to FLAC next to them: `flac --verify` decodes what it
 * wrote and compares it with the WAV, `flac -t` then tests the file (its audio MD5). Only
 * when every file passed are the WAVs deleted. On any failure the FLACs made so far are
 * removed and the WAVs left as they were. A FLAC of the same name already there stops it
 * before anything is written.
 */
export async function convertWavsToFlac(
  dir: string,
  wavs: string[],
  onFile: (wav: string, flac: string) => void = () => {},
  run: Run = runTool,
): Promise<string[]> {
  const existing = new Set((await fs.readdir(dir)).map((n) => n.toLowerCase()));
  const taken = wavs.map(flacNameOf).filter((f) => existing.has(f.toLowerCase()));
  if (taken.length > 0) throw new Error(`FLAC file(s) there already: ${taken.join(', ')}`);

  const made: string[] = [];
  try {
    for (const wav of wavs) {
      const flac = flacNameOf(wav);
      made.push(flac);
      const target = path.join(dir, flac);
      await run('flac', ['--best', '--verify', '--silent', '-o', target, path.join(dir, wav)]);
      await run('flac', ['--test', '--silent', target]);
      onFile(wav, flac);
    }
  } catch (err) {
    await Promise.all(made.map((f) => fs.rm(path.join(dir, f), { force: true })));
    throw err;
  }
  for (const wav of wavs) await fs.rm(path.join(dir, wav));
  return made;
}
