import { describe, expect, it, vi } from 'vitest';

import type { AlbumLayout } from '../types.js';
import { chooseArtist, normName, resetRepairSession } from './folder.js';
import { setPrompt, withAuto } from './prompt.js';

describe('normName', () => {
  it('ignores case and punctuation', () => {
    expect(normName("Give'em Hell")).toBe(normName('Give Em Hell'));
    expect(normName('Kaada & Mike Patton')).toBe(normName('Kaada, Mike Patton'));
  });

  it('keeps letters of every script, ø and é included', () => {
    expect(normName('Hunden Tok Hønene Våre')).not.toBe(normName('Hunden Tok Hnene Vre'));
    expect(normName('Кино')).not.toBe(normName('Аквариум'));
    expect(normName('Кино')).toBe('кино');
  });

  it('reads a decomposed é as the composed one', () => {
    expect(normName('Café'.normalize('NFD'))).toBe(normName('Café'));
  });
});

describe('chooseArtist', () => {
  const layout = (artistName: string): AlbumLayout =>
    ({ artistName, albumFolder: '2009 Cities', albumPath: `/lib/F/${artistName}/2009 Cities` }) as AlbumLayout;
  const ljungkvist = { artists: ['Fredrik Ljungkvist', 'Yun Kan 10'], artistCredit: 'Fredrik Ljungkvist, Yun Kan 10' };

  it('--auto takes all credits when they make a folder name', async () => {
    resetRepairSession();
    setPrompt(async (q) => {
      throw new Error(`unexpected prompt: ${q}`);
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const name = await withAuto(() => chooseArtist(layout('Fredrik Ljungkvist & Yun Kan 10'), [], ljungkvist));
    expect(name).toBe('Fredrik Ljungkvist, Yun Kan 10');
    vi.restoreAllMocks();
  });

  it('--auto takes Discogs’ first artist when there is one credit', async () => {
    resetRepairSession();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const name = await withAuto(() =>
      chooseArtist(layout('Ljungkvist Fredrik'), [], { artists: ['Fredrik Ljungkvist'], artistCredit: undefined }),
    );
    expect(name).toBe('Fredrik Ljungkvist');
    vi.restoreAllMocks();
  });
});
