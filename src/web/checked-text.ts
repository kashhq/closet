import { storedText } from '../wardrobe/agent-requests';
import { HttpError } from './errors';
import type { Translated } from './i18n';

/**
 * A stored text's one length check on every surface, before the write, so
 * a bad one is a 400, never its check constraint's 500; the route schemas
 * only bound what is sent. Used by agent requests (body, answer) and
 * housekeeping proposals (the agent's reason, the owner's dismissal).
 */

/** A text's limit and its refusals' words. */
export interface TextRule {
  max: number;
  blank: () => Translated;
  tooLong: () => Translated;
}

/** `raw` as stored (storedText: trimmed), 1..max code points, as the constraints' char_length counts. */
export function checkedText(raw: string, rule: TextRule): string {
  const text = storedText(raw);
  if (text.length === 0) throw new HttpError(400, rule.blank());
  if ([...text].length > rule.max) throw new HttpError(400, rule.tooLong());
  return text;
}
