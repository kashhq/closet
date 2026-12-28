import { describe, expect, it } from 'vitest';
import { CONDITIONS } from '../../wardrobe/properties';
import { OWNER_DISMISS_REASONS } from '../../wardrobe/suggestions';
import { INSTRUCTIONS, READ_ONLY_INSTRUCTIONS } from './instructions';
import { mcpTools } from './tools';

/*
 * Every snake_case word the instructions name is a registered tool (#1449):
 * the agent finds tools by these names, so a misspelled or renamed tool
 * sends it looking for one that is not there. The few that are not tools
 * are values a tool takes or answers.
 */
const NOT_TOOLS = new Set<string>([
  ...OWNER_DISMISS_REASONS,
  ...CONDITIONS,
  // suggest_garment's options answer for an option past the link budget.
  'rate_limited',
]);

// Every tool, the weather's included: a name only it has still exists.
const REGISTERED = new Set(mcpTools({ weather: true }).map(({ name }) => name));

function unknownNames(text: string): string[] {
  const named = new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g));
  return [...named].filter(
    (name) => !REGISTERED.has(name) && !NOT_TOOLS.has(name),
  );
}

describe('the server instructions', () => {
  it.each([
    ['INSTRUCTIONS', INSTRUCTIONS],
    ['READ_ONLY_INSTRUCTIONS', READ_ONLY_INSTRUCTIONS],
  ])('%s name only registered tools', (_label, text) => {
    expect(unknownNames(text)).toEqual([]);
  });

  // #1475: the agent saved a product to learn whether it fit, then withdrew it.
  it('checks a candidate with goes_with_closet before suggest_garment', () => {
    expect(INSTRUCTIONS).toContain(
      '6. goes_with_closet: check a candidate before suggest_garment',
    );
  });

  // #1385: the owner's constraints are read first, and a conflict only warns.
  it('reads the constraints first and never offers an avoided material knowingly', () => {
    expect(INSTRUCTIONS).toMatch(
      /2\. [^\n]*Read the profile's constraints before you choose anything: never offer a piece listing a material in avoidedMaterials knowingly/,
    );
    expect(INSTRUCTIONS).toMatch(
      /`conflicts` answer [^\n]*only the pieces still to buy, never closet garments[^\n]*is a warning, never a refusal/,
    );
    expect(INSTRUCTIONS).toContain('other and the owner');
  });

  // #1476: the agent learned only from the owner that an outfit broke a rule
  // or fit no weather; #1491: checking, then proposing, is one call.
  it('proposes an outfit with ifFits, so one that fails the checks is never proposed', () => {
    expect(INSTRUCTIONS).toMatch(
      /7\. suggest_outfit [^\n]*Propose each with ifFits: true and the day and occasion it is for/,
    );
  });

  // #1384 PR C2: before it, an agent told "I bought it" could only add a
  // closet garment, a duplicate of the wishlist row.
  it('sends a purchase the owner reports to a bought proposal, never a new closet garment', () => {
    expect(INSTRUCTIONS).toMatch(
      /says they bought something[^.]*propose_housekeeping action bought on that wishlist item, never a new closet garment/,
    );
  });

  // #1478: the agent kept its own list of duplicates; the app's check finds them.
  it("sends a duplicate hunt through search_garments' likelyDuplicates to propose_housekeeping's merge", () => {
    expect(INSTRUCTIONS).toMatch(
      /search_garments with likelyDuplicates[^.]*input of propose_housekeeping’s merge/,
    );
  });

  // #1477: coverage said what was missing against targets, not what the
  // week cannot dress nor what the closet has too much of.
  it('makes an uncovered situation a gap and an over-represented group no need', () => {
    expect(INSTRUCTIONS).toMatch(
      /3\. Find real gaps with get_closet_coverage:[^']*uncovered situation lacks[^']*Never propose more of an overRepresented group/,
    );
  });

  // #1490: a one-off shopping ask cost 12 to 16 calls, most of them ceremony.
  it('lets a one-off ask skip start_session and create_option_group', () => {
    expect(INSTRUCTIONS).toMatch(
      /A one-off ask[^.]*may skip both: the first suggest_garment with needName[^.]*sessionTitle opens the session and the need/,
    );
  });

  // #1535: asked to style, the agent went shopping for a coat the owner had
  // only noted, or anchored on real products alone.
  it('styles with what the owner is looking for, and shops for it only when asked or when a find fits', () => {
    expect(INSTRUCTIONS).toMatch(
      /Style with what the owner is looking for[^\n]*Search for products for one only when the owner asks, or when something you came across clearly fits/,
    );
    expect(INSTRUCTIONS).toMatch(
      /create_garment, destination wishlist, lookingFor true/,
    );
  });

  it('catches a misspelled tool name', () => {
    expect(
      unknownNames(
        INSTRUCTIONS.replace('get_closet_coverage', 'get_closet_coverge'),
      ),
    ).toEqual(['get_closet_coverge']);
  });
});
