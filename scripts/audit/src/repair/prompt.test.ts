import { afterEach, describe, expect, it, vi } from 'vitest';

import { ask, setPrompt, withAuto } from './prompt.js';

describe('withAuto', () => {
  afterEach(() => vi.restoreAllMocks());

  it('answers only prompts that name a sure answer, and only inside it', async () => {
    const asked: string[] = [];
    setPrompt(async (q) => {
      asked.push(q);
      return 'typed';
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await withAuto(() => ask('Apply? ', undefined, 'y'))).toBe('y');
    expect(await withAuto(() => ask('Brackets: '))).toBe('typed');
    expect(await ask('Apply? ', undefined, 'y')).toBe('typed');
    expect(asked).toEqual(['Brackets: ', 'Apply? ']);
  });

  it('is off again after an error', async () => {
    setPrompt(async () => 'typed');
    await expect(withAuto(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await ask('Apply? ', undefined, 'y')).toBe('typed');
  });
});
