import { afterEach, describe, expect, it, vi } from 'vitest';

import { ask, INPUT_ENDED, QuitSignal, setPrompt, setRestartable, withAuto } from './prompt.js';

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

describe('input ended (piped answers ran out)', () => {
  afterEach(() => {
    setRestartable(false);
    vi.restoreAllMocks();
  });

  it('in an album: quits as a confirmed q, without asking', async () => {
    const asked: string[] = [];
    setPrompt(async (q) => (asked.push(q), INPUT_ENDED));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    setRestartable(true);
    await expect(ask('  Choice [1]: ')).rejects.toBeInstanceOf(QuitSignal);
    expect(asked).toEqual(['  Choice [1]: ']);
    expect(log.mock.calls.join('\n')).toMatch(/Input ended: repair stopped\./);
  });

  it('at the quit question: quits', async () => {
    const answers = ['q', INPUT_ENDED];
    setPrompt(async () => answers.shift() as string);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    setRestartable(true);
    await expect(ask('  Choice [1]: ')).rejects.toBeInstanceOf(QuitSignal);
  });

  it('outside an album: ends the run', async () => {
    setPrompt(async () => INPUT_ENDED);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    await expect(ask('Continue? ')).rejects.toThrow('exit 0');
    expect(exit).toHaveBeenCalledWith(0);
  });
});
