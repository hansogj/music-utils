import { describe, expect, it } from 'vitest';

import { numberTracklist } from './discogs.js';
import { alignByTitle, describeAlignment, withoutPartMarker } from './track-align.js';

// Charlie Haden, Liberation Music Orchestra (Discogs r5988868).
const HADEN = numberTracklist([
  { position: '1', title: 'The Introduction' },
  { position: '2', title: 'Song Of The United Front' },
  { position: '3a', title: 'El Quinto Regimento (The Fifth Regiment)' },
  { position: '3b', title: 'Los Cuatro Generales (The Four Generals)' },
  { position: '3c', title: 'Viva La Quince Brigada (Long Live The Fifteenth Brigade)' },
  { position: '4', title: 'The Ending To The First Side' },
  { position: '5', title: 'Song For Ché' },
  { position: '6', title: 'War Orphans' },
  { position: '7', title: 'The Interlude (Drinking Music)' },
  { position: '8', title: "Circus '68 '69" },
  { position: '9', title: 'We Shall Overcome' },
]);

const HADEN_LOCAL = [
  'The Introduction',
  'Song of the United Front',
  'El quinto reqimiento (The Fifth Regiment)',
  'The Ending to the First Side',
  'Song for Ché',
  'War Orphans',
  'The Interlude (Drinking Music)',
  'Circus ’68 ’69',
  'We Shall Overcome',
];

describe('alignByTitle', () => {
  it('joins lettered tracks into the one file that holds them', () => {
    const rows = alignByTitle(HADEN_LOCAL, HADEN)!;
    expect(rows).toHaveLength(9);
    expect(rows[2]).toMatchObject({
      kind: 'join',
      no: 3,
      position: '3a–3c',
      title:
        'El Quinto Regimento (The Fifth Regiment) / Los Cuatro Generales (The Four Generals) / Viva La Quince Brigada (Long Live The Fifteenth Brigade)',
    });
    expect(rows[3]).toMatchObject({ kind: 'one', no: 4, title: 'The Ending To The First Side' });
    expect(rows.map((r) => r.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(describeAlignment(rows, (i) => i + 1)).toEqual(['03 ← 3a–3c joined']);
  });

  it('splits one track over the files that hold its parts', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Opening' },
      { position: '2', title: 'Long Song' },
      { position: '3', title: 'Closing' },
    ]);
    const rows = alignByTitle(['Opening', 'Long Song pt 1', 'Long Song (Part 2)', 'Closing'], tracks)!;
    expect(rows.map((r) => [r.no, r.title, r.kind])).toEqual([
      [1, 'Opening', 'one'],
      [2, 'Long Song (Part 1)', 'split'],
      [3, 'Long Song (Part 2)', 'split'],
      [4, 'Closing', 'one'],
    ]);
    expect(describeAlignment(rows, (i) => i + 1)).toEqual(['02–03 ← 2 split']);
  });

  it('splits a track Discogs gives as a range over as many files (Signal 66: "1-7")', () => {
    const tracks = numberTracklist([
      { position: '1-7', title: 'Signal 66' },
      { position: '8-9', title: 'Ark' },
      { position: '10-16', title: 'North Car Roulette' },
    ]);
    const local = [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => `Signal 66, Part ${n}`),
      'Ark, Part 1',
      'Ark, Part 2',
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => `North Car Roulette, Part ${n}`),
    ];
    const rows = alignByTitle(local, tracks)!;
    expect(rows).toHaveLength(16);
    expect(rows[6]).toMatchObject({ no: 7, title: 'Signal 66 (Part 7)', kind: 'split', score: 1 });
    expect(rows[8]).toMatchObject({ no: 9, title: 'Ark (Part 2)' });
    expect(describeAlignment(rows, (i) => i + 1)).toEqual([
      '01–07 ← 1-7 split',
      '08–09 ← 8-9 split',
      '10–16 ← 10-16 split',
    ]);
  });

  it('joins dotted parts of a track (Caillou: 10.1, 10.2, 10.3) into the one file', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Les Carpates' },
      { position: '2', title: '200 Toiles' },
      { position: '3.1', title: 'Nébuleuse Part 1.' },
      { position: '3.2', title: '(silence)' },
      { position: '3.3', title: 'Untitled' },
    ]);
    const rows = alignByTitle(['Les Carpates', '200 Toiles', 'Nébuleuse'], tracks)!;
    expect(rows[2]).toMatchObject({
      kind: 'join',
      position: '3.1–3.3',
      title: 'Nébuleuse Part 1. / (silence) / Untitled',
    });
  });

  it('joins plain tracks titled as parts (Northern Lands Part I, Part II) into the one file', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Moving' },
      { position: '2', title: 'Northern Lands Part I' },
      { position: '3', title: 'Northern Lands Part II' },
      { position: '4', title: 'Simple Life' },
    ]);
    const rows = alignByTitle(['Moving', 'Northern Lands', 'Simple Life'], tracks)!;
    expect(rows[1]).toMatchObject({
      kind: 'join',
      position: '2–3',
      title: 'Northern Lands Part I / Northern Lands Part II',
      score: 1,
    });
  });

  it('does not join plain tracks that are not parts of one piece', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Moving' },
      { position: '2', title: 'Northern Lands' },
      { position: '3', title: 'Southern Seas' },
    ]);
    expect(alignByTitle(['Moving', 'Northern Lands'], tracks)).toBeUndefined();
  });

  it('joins unlettered tracks only when the joined title matches clearly better', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Intro' },
      { position: '2', title: 'Sunrise' },
      { position: '3', title: 'Sunset' },
    ]);
    expect(alignByTitle(['Intro', 'Sunrise / Sunset'], tracks)?.[1]).toMatchObject({
      kind: 'join',
      title: 'Sunrise / Sunset',
    });
  });

  it('leaves unrelated bonus tracks alone', () => {
    const tracks = numberTracklist([
      { position: '1', title: 'Opening' },
      { position: '2', title: 'Closing' },
      { position: '3', title: 'Bonus Jam (Live)' },
    ]);
    expect(alignByTitle(['Opening', 'Closing'], tracks)).toBeUndefined();
  });

  it('does nothing when the counts match or a title fits nowhere', () => {
    expect(alignByTitle(['A song'], numberTracklist([{ position: '1', title: 'A song' }]))).toBeUndefined();
    expect(alignByTitle([], HADEN)).toBeUndefined();
    expect(alignByTitle(['Something else', ...HADEN_LOCAL.slice(1)], HADEN)).toBeUndefined();
  });
});

describe('withoutPartMarker', () => {
  it.each([
    ['Long Song pt 1', 'Long Song'],
    ['Long Song (Part 2)', 'Long Song'],
    ['Long Song, Pt. II', 'Long Song'],
    ['Nébuleuse Part 1.', 'Nébuleuse'],
    ['Rampart IV', 'Rampart IV'],
    ['Long Song (cont.)', 'Long Song'],
    ['Partisan', 'Partisan'],
  ])('%s → %s', (title, want) => expect(withoutPartMarker(title)).toBe(want));
});
