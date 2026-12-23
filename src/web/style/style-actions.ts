import type { Logger } from '../../logger';
import { type ActionDeps, logOp, type ProposalSource } from '../op-log';
import type { Actor } from '../sharing/access';
import {
  addOutfitRule,
  deleteOutfitRule,
  type NewOutfitRule,
  saveStyleProfile,
} from './queries';
import type { StyleProfileSave } from './validation';

/** The style profile's writes (#712): the one place each logs its outcome, whichever door called it. */

export async function saveProfile(
  { db, logger }: ActionDeps,
  actor: Actor,
  fields: StyleProfileSave,
): Promise<void> {
  await saveStyleProfile(db, actor.userId, fields);
  logProfileSaved(logger, actor, fields);
}

/**
 * The one `style.profile.saved` line, whichever door saved it: a profile
 * proposal's confirm (#1492) runs saveStyleProfile in its own transaction,
 * then this with its proposal.
 */
export function logProfileSaved(
  logger: Logger,
  actor: Actor,
  fields: StyleProfileSave,
  proposal?: ProposalSource,
): void {
  logOp(logger, actor, 'style.profile.saved', {
    ...proposal,
    styles: fields.styles?.length ?? 0,
    colours: fields.palette?.length ?? 0,
    // Left out when kept as stored (a page cached before #1385).
    ...(fields.warmthTendency !== undefined && {
      avoidedMaterials: fields.avoidedMaterials?.length ?? 0,
      warmthTendency: fields.warmthTendency,
      categoryCeilings: Object.keys(fields.categoryBudgets ?? {}).length,
    }),
  });
}

/**
 * A rule added, or `'duplicate'` when the actor holds it already
 * (`changed: false`: the page shows it as a refused form, the API as
 * `added: false`).
 */
export async function addRule(
  { db, logger }: ActionDeps,
  actor: Actor,
  rule: NewOutfitRule,
): Promise<number | 'duplicate'> {
  const added = await addOutfitRule(db, actor, rule);
  logOp(logger, actor, 'outfit.rule.added', {
    ruleId: added === 'duplicate' ? null : added,
    kind: rule.kind,
    changed: added !== 'duplicate',
  });
  return added;
}

export async function removeRule(
  { db, logger }: ActionDeps,
  actor: Actor,
  id: number,
): Promise<void> {
  await deleteOutfitRule(db, actor, id);
  logOp(logger, actor, 'outfit.rule.removed', { ruleId: id });
}
