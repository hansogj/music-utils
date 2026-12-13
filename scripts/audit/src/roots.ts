import fs from 'node:fs/promises';
import path from 'node:path';

const GLOB_CHARS = /[*?[{]/;

// The --root values: --root=<p> and --root <p>, each followed by the bare words after it, which is
// what the shell leaves when it expands an unquoted --root /music/M/Magma* into several folders.
export function rootArgs(args: string[]): string[] {
  return args.flatMap((arg, i) => {
    if (arg.startsWith('--root=')) return [arg.slice('--root='.length), ...bareAfter(args, i)];
    return arg === '--root' ? bareAfter(args, i) : [];
  });
}

function bareAfter(args: string[], i: number): string[] {
  const end = args.findIndex((a, j) => j > i && a.startsWith('-'));
  return args.slice(i + 1, end < 0 ? undefined : end);
}

export class NoMatchError extends Error {}

const isDir = async (p: string) => (await fs.stat(p).catch(() => undefined))?.isDirectory() ?? false;

// Each pattern resolved against cwd; one with * ? [ or { that isn't a folder as written ("Magma
// [Live]") becomes the folders it matches (files left out). Sorted; duplicates go, and so does a
// folder inside another root (walked anyway).
export async function expandRoots(patterns: string[], cwd = process.cwd()): Promise<string[]> {
  const expanded: string[] = [];
  for (const pattern of patterns.length > 0 ? patterns : ['.']) {
    const resolved = path.resolve(cwd, pattern);
    if (!GLOB_CHARS.test(pattern) || (await isDir(resolved))) {
      expanded.push(resolved);
      continue;
    }
    const hits: string[] = [];
    for await (const hit of fs.glob(resolved)) if (await isDir(hit)) hits.push(hit);
    if (hits.length === 0) throw new NoMatchError(`No folder matches ${pattern}`);
    expanded.push(...hits);
  }
  const unique = [...new Set(expanded)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return unique.filter((root) => !unique.some((other) => other !== root && isInside(root, other)));
}

const isInside = (dir: string, parent: string) => {
  const rel = path.relative(parent, dir);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
