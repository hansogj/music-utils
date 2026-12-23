import readline from 'node:readline/promises';

import chalk from 'chalk';

// Prompts for the repair session: ask() ("o" restarts the album), setPrompt() for tests,
// RestartSignal / BackSignal.

// Created lazily on first prompt: an eager readline at import time resumes stdin,
// which keeps non-interactive runs (--json, plain report) alive forever on a TTY.
let rl: readline.Interface | undefined;

export function closeRl() {
  rl?.close();
  rl = undefined;
}

// The answer a prompt gives for Ctrl+C (tests answer it too).
export const CTRL_C = '\u0003';

// The answer a prompt gives when its input has ended (piped answers ran out): ask() then
// ends the run as a confirmed q does.
export const INPUT_ENDED = '\u0004';

// stdin ended or readline closed by it ("readline was closed" from question()).
const inputGone = (input?: readline.Interface) =>
  process.stdin.readableEnded || (input as { closed?: boolean } | undefined)?.closed === true;
const isClosedError = (err: unknown) => (err as { code?: string })?.code === 'ERR_USE_AFTER_CLOSE';

// The question waiting for an answer: Ctrl+C aborts it.
let pending: AbortController | undefined;

// Ctrl+C at a prompt answers it with CTRL_C; anywhere else (a Discogs fetch, waiting for
// the scan) it ends the run, as it did before readline caught it.
function openRl(): readline.Interface {
  // No prompt of its own: clearing the line after Ctrl+C would draw readline's "> ".
  const created = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '' });
  created.on('SIGINT', () => (pending ? pending.abort() : abortRun()));
  return created;
}

function abortRun(): never {
  closeRl();
  console.log('\n  Repair aborted.');
  process.exit(130);
}

// `prefill` is typed into the input line for the user to edit.
export let prompt = async (q: string, prefill?: string): Promise<string> => {
  rl ??= openRl();
  if (inputGone(rl)) return INPUT_ENDED;
  const abort = new AbortController();
  pending = abort;
  const input = rl;
  let onClose = () => {};
  // A question pending when input ends never settles: answer it from the close.
  const closed = new Promise<string>((resolve) => (onClose = () => resolve(INPUT_ENDED)));
  input.once('close', onClose);
  try {
    const answer = input.question(q, { signal: abort.signal });
    if (prefill) input.write(prefill);
    return await Promise.race([answer, closed]);
  } catch (err) {
    if (isClosedError(err)) return INPUT_ENDED;
    if (!abort.signal.aborted) throw err;
    input.write(null, { ctrl: true, name: 'u' }); // drop what was typed
    return CTRL_C;
  } finally {
    input.off('close', onClose);
    pending = undefined;
  }
};

// Lines until an empty one, as pasted: readline's question() would take the first line
// and drop the rest.
let promptLines = (): Promise<string[]> => {
  rl ??= openRl();
  const input = rl;
  return new Promise((resolve) => {
    const lines: string[] = [];
    if (inputGone(input)) return resolve(lines);
    const done = () => {
      input.off('line', onLine);
      input.off('close', done);
      resolve(lines);
    };
    const onLine = (line: string) => (line.trim() ? void lines.push(line) : done());
    input.on('line', onLine);
    input.on('close', done); // input ended before the empty line
  });
};

// Tests answer prompts through this instead of stdin; pasted lines are answers too, one
// per prompt, ending with ''.
export function setPrompt(fn: (q: string, prefill?: string) => Promise<string>): void {
  prompt = fn;
  promptLines = async () => {
    const lines: string[] = [];
    for (let line = await fn(''); line.trim(); line = await fn('')) lines.push(line);
    return lines;
  };
}

export function askLines(): Promise<string[]> {
  return promptLines();
}

// Answers that leave the prompt: thrown by ask(), caught by repairAlbum(). Error handlers
// around actions pass them on (instanceof PromptSignal).
export class PromptSignal extends Error {}

// Answering "o" at any prompt while an album is being repaired starts that album over.
export class RestartSignal extends PromptSignal {
  constructor() {
    super('restart album');
  }
}

// "q" or Ctrl+C at any prompt, confirmed: ends the repair run.
export class QuitSignal extends PromptSignal {
  constructor() {
    super('quit repair');
  }
}

// The album was set aside after a rename clash (repair/clash.ts): nothing more to repair in it.
export class SetAsideSignal extends PromptSignal {
  constructor(
    readonly heldAt: string,
    readonly existing: string,
  ) {
    super('album set aside');
  }
}

// [i] Skip and ignore: the album gets the .ignore-music-audit marker and is left (repairAlbum()).
export class IgnoreSignal extends PromptSignal {
  constructor() {
    super('album ignored');
  }
}

let restartable = false;

// On while an album is being repaired: then "o" restarts it and "q" / Ctrl+C quit.
export function setRestartable(on: boolean): void {
  restartable = on;
}

// --auto: while on (withAuto()), a prompt that names its sure answer (ask()'s `auto`) is
// answered with it, shown as "(auto)"; every other prompt still asks.
let autoOn = false;

export async function withAuto<T>(fn: () => Promise<T>): Promise<T> {
  const was = autoOn;
  autoOn = true;
  try {
    return await fn();
  } finally {
    autoOn = was;
  }
}

export async function ask(q: string, prefill?: string, auto?: string): Promise<string> {
  if (autoOn && auto !== undefined) {
    console.log(`${q}${chalk.dim(`(auto) ${auto || 'Enter'}`)}`);
    return auto;
  }
  while (true) {
    const raw = await prompt(q, prefill);
    if (raw === INPUT_ENDED) inputEnded();
    if (!restartable) {
      if (raw === CTRL_C) abortRun(); // no album to finish
      return raw.trim();
    }
    const answer = raw.trim();
    if (answer.toLowerCase() === 'o') throw new RestartSignal();
    if (raw !== CTRL_C && answer.toLowerCase() !== 'q') return answer;
    // Guards a stray q; Ctrl+C here quits at once.
    const sure = await prompt('  Quit repair? [Y/n] ');
    if (sure === INPUT_ENDED) inputEnded();
    if (sure === CTRL_C || sure.trim().toLowerCase() !== 'n') throw new QuitSignal();
  }
}

// No more answers (piped input ran out): in an album, as a confirmed q (the folder rename
// agreed to runs, then the summary); elsewhere the run ends.
function inputEnded(): never {
  console.log(chalk.dim('\n  Input ended: repair stopped.'));
  if (restartable) throw new QuitSignal();
  closeRl();
  process.exit(0);
}

export class BackSignal extends Error {
  constructor() {
    super('back');
  }
}
