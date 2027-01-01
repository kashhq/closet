/**
 * Bidi overrides and isolates (U+202A-E, U+2066-9), the marks
 * (U+200E/F, U+061C), zero-width characters (U+200B-D, U+2060, U+FEFF)
 * and every control character, line breaks included: what would let a
 * name read as something else, or as several lines.
 */
const HIDDEN =
  // eslint-disable-next-line no-control-regex -- the control characters are what it removes
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu;

/**
 * Text a stranger or the user typed, as the page shows it: the hidden
 * characters removed, NFKC (so a fullwidth or styled letter is the letter),
 * whitespace collapsed, at most `max` characters. Removed before and after
 * NFKC, which can compose new code points but no hidden one from visible
 * ones.
 */
export function displayText(raw: string, max: number): string {
  const text = raw
    .replace(HIDDEN, ' ')
    .normalize('NFKC')
    .replace(HIDDEN, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return [...text].slice(0, max).join('').trim();
}
