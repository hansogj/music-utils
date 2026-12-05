import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// music-audit runs from the checkout (never published). Changesets versions and tags it like
// the published packages (privatePackages in .changeset/config.json): at a release tag its
// version is that tag's, "0.3.0"; past one, the commits since and the commit that runs,
// "0.3.0+2 (c41201f, main, 2026-12-04)". Before the first tag, package.json's version and the
// commit; without git (or outside a checkout), package.json's version.

const TAG_PREFIX = '@hansogj/music-audit@';

const here = path.dirname(fileURLToPath(import.meta.url));

// The checkout's top folder: the nearest folder above `dir` with a .git (a folder, or a
// file in a worktree).
function checkoutOf(dir: string): string | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8')) as { version: string };
  return pkg.version;
}

/** The newest release tag before HEAD and the commits since it; none before the first tag. */
function releaseTag(describe: () => string): { version: string; since: number } | undefined {
  try {
    const m = describe().match(/^@hansogj\/music-audit@(.+)-(\d+)-g[0-9a-f]+$/);
    return m ? { version: m[1], since: Number(m[2]) } : undefined;
  } catch {
    return undefined; // no tag yet (or a shallow clone without tags)
  }
}

/** The running code's version: its release tag's, with the commit when past it; see above. */
export function auditVersion(dir = here): string {
  const top = checkoutOf(dir);
  if (top) {
    // safe.directory: under sudo the checkout belongs to another user, and git refuses it.
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', `safe.directory=${top}`, '-C', top, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    try {
      const [commit, date] = git('log', '-1', '--format=%h %cs').split(' ');
      const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
      const at = `(${commit}, ${branch}, ${date})`;
      const tag = releaseTag(() => git('describe', '--tags', '--long', '--match', `${TAG_PREFIX}*`));
      if (!tag) return `${packageVersion()} ${at}`;
      return tag.since === 0 ? tag.version : `${tag.version}+${tag.since} ${at}`;
    } catch {
      // no git on PATH, or not a repository after all
    }
  }
  return packageVersion();
}
