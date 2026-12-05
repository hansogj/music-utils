import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { auditVersion } from './version.js';

const pkgVersion = async (): Promise<string> =>
  (JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

describe('auditVersion', () => {
  it('is a version in this checkout', () => {
    // A tag ("0.3.0"), a tag and the commits since ("0.3.0+2 (c41201f, main, …)"), or before the
    // first tag (or in CI's shallow clone) package.json's version and the commit. CI checks out
    // a detached HEAD: the branch is then "HEAD".
    expect(auditVersion()).toMatch(/^\d+\.\d+\.\d+(?:(?:\+\d+)? \([0-9a-f]{7,}, \S+, \d{4}-\d\d-\d\d\))?$/);
  });

  it("is package.json's version outside a checkout", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-version-'));
    try {
      expect(auditVersion(dir)).toBe(await pkgVersion());
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  describe('in a repository with music-audit tags', () => {
    let repo: string;
    // Whatever the user's git config says: no signing, no hooks (a global core.hooksPath would
    // run them here), a known identity.
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          ...['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t'],
          ...['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null'],
          ...args,
        ],
        { encoding: 'utf8' },
      ).trim();
    const commit = (msg: string) => git('commit', '--allow-empty', '-q', '-m', msg);
    const head = () => git('log', '-1', '--format=%h %cs').split(' ');

    // Run from a git hook (the pre-commit precommit), git's GIT_DIR, GIT_INDEX_FILE … point at
    // the outer repository, for the test's git and auditVersion()'s alike.
    const saved: Record<string, string | undefined> = {};
    beforeEach(async () => {
      for (const key of Object.keys(process.env).filter((k) => k.startsWith('GIT_'))) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      repo = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-version-repo-'));
      git('init', '-q', '-b', 'main');
      commit('first');
    });
    afterEach(async () => {
      Object.assign(process.env, saved);
      await fs.rm(repo, { recursive: true, force: true });
    });

    it("is package.json's version and the commit before the first tag", async () => {
      const [hash, date] = head();
      expect(auditVersion(repo)).toBe(`${await pkgVersion()} (${hash}, main, ${date})`);
    });

    it("is the tag's version at the tag, whatever other packages are tagged", () => {
      git('tag', '@hansogj/music-audit@0.3.0');
      commit('second');
      git('tag', '@hansogj/music-audit@0.4.0');
      git('tag', '@hansogj/music-utils@2.4.0');
      expect(auditVersion(repo)).toBe('0.4.0');
    });

    it('adds the commits since the tag and the commit that runs past it', () => {
      git('tag', '@hansogj/music-audit@0.3.0');
      commit('second');
      git('tag', '@hansogj/music-utils@2.4.0');
      commit('third');
      const [hash, date] = head();
      expect(auditVersion(repo)).toBe(`0.3.0+2 (${hash}, main, ${date})`);
    });
  });
});
