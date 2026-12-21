import { splitChangeset } from '../info-txt.js';
import type { AlbumLayout, Issue } from '../types.js';

// U+2215 DIVISION SLASH — the required disc separator (not regular U+002F SOLIDUS)
const DISC_NO_SPLIT = '∕';

const ALBUM_STARTS_WITH_YEAR = /^\d{4}\s+\S/;
// Detects any (Disc X<sep>Y) not written "(Disc X∕Y)": a separator other than ∕ (U+2215)
// ("Disc 1/2", "Disc 1-2", "Disc 1 of 2", "Disc 1.2") or a lower-case "disc".
const DISC_ANY = /\(\s*disc\s+(\d+)(.*?)(\d+)\s*\)/i;
const DISC_CORRECT = /\(Disc \d+∕\d+\)/;
const AUX_WRONG_BRACKETS = /\{[^}]+\}/;

// Articles stripped when determining expected initial letter for the [A-Z] dir
const SORT_ARTICLES = /^(the|a|an|los|il|la|el|le|den)\s+/i;

// The letter folder an artist belongs under: "The Doors" → "D".
export function expectedLetter(artistName: string): string {
  return artistName.replace(SORT_ARTICLES, '').charAt(0).toUpperCase();
}

// The letter folders the user kept the album under: "letter kept: F (expected D)" lines in
// info.txt's Changeset (noteLetterKept() in repair/folder.ts).
export function keptLetters(infoTxt?: string): Set<string> {
  const entries = infoTxt ? splitChangeset(infoTxt).entries : [];
  return new Set(entries.flatMap((e) => e.match(/letter kept: (\S+)/)?.[1]?.toUpperCase() ?? []));
}

export function checkFolderFormat(layout: AlbumLayout, infoTxt?: string): Issue[] {
  const issues: Issue[] = [];
  const { letterDir, artistName, albumFolder } = layout;

  // Check the [A-Z] letter directory matches the artist initial, unless the user kept it
  if (letterDir && !keptLetters(infoTxt).has(letterDir.toUpperCase())) {
    const expected = expectedLetter(artistName);
    const actual = letterDir.toUpperCase();

    if (actual !== expected) {
      issues.push({
        severity: 'SEVERE',
        code: 'WRONG_LETTER_DIR',
        message: `Artist "${artistName}" sits under "${letterDir}" but should be under "${expected}"`,
        suggestion: `Move the album to ${expected}/${artistName}`,
      });
    }
  }

  // Album folder must start with 4-digit year
  if (!ALBUM_STARTS_WITH_YEAR.test(albumFolder)) {
    const yearGuess = albumFolder.match(/\b(19|20)\d{2}\b/)?.[0];
    issues.push({
      severity: 'SEVERE',
      code: 'MISSING_YEAR_PREFIX',
      message: `Album folder "${albumFolder}" does not start with a 4-digit year`,
      suggestion: yearGuess
        ? `Rename to "${yearGuess} ${albumFolder.replace(yearGuess, '').trim()}"`
        : `Rename to "YYYY ${albumFolder}" with the correct release year`,
    });
  }

  // A disc part must read "(Disc n∕m)": the separator ∕ (U+2215), "Disc" capitalised.
  if (DISC_ANY.test(albumFolder) && !DISC_CORRECT.test(albumFolder)) {
    const fixed = albumFolder.replace(/\(\s*disc\s+(\d+)\D*?(\d+)\s*\)/gi, `(Disc $1${DISC_NO_SPLIT}$2)`);
    const wrongSep = !/\(\s*disc\s+\d+∕\d+\s*\)/i.test(albumFolder);
    issues.push({
      severity: 'SEVERE',
      code: 'WRONG_DISC_SEPARATOR',
      message: wrongSep
        ? `Disc notation in "${albumFolder}" uses wrong separator; required: "∕" (U+2215 DIVISION SLASH)`
        : `Disc notation in "${albumFolder}" must read "(Disc n∕m)"`,
      suggestion: `Rename to: "${fixed}"`,
    });
  }

  // Aux info must use square brackets, not curly braces
  if (AUX_WRONG_BRACKETS.test(albumFolder)) {
    issues.push({
      severity: 'SEVERE',
      code: 'WRONG_AUX_BRACKETS',
      message: `Album folder uses "{}" for auxiliary info; must use "[]"`,
      suggestion: `Rename: replace { } with [ ] in "${albumFolder}"`,
    });
  }

  return issues;
}
