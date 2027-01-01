import { describe, expect, it } from 'vitest';
import { displayText } from './display-text';

describe('displayText', () => {
  it('strips bidi controls, zero-width characters and line breaks, then NFKC', () => {
    expect(displayText('Clau\u202Ede\u2066x\u2069\u200B\u200E\u061C', 60)).toBe(
      'Clau de x',
    );
    expect(displayText('Closet\nsecurity\r\ncheck', 60)).toBe(
      'Closet security check',
    );
    expect(displayText('Ｃｌｏｓｅｔ', 60)).toBe('Closet');
  });

  it('cuts at the cap by characters', () => {
    expect([...displayText('é'.repeat(100), 60)]).toHaveLength(60);
  });
});
