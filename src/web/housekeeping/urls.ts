/** The agent's housekeeping proposals (#1384): the list, a proposal, its confirm and dismiss. */
export const HOUSEKEEPING_PATH = '/housekeeping';

export function proposalUrl(id: number, suffix = ''): string {
  return `${HOUSEKEEPING_PATH}/${id}${suffix}`;
}

/** The list's next page: the proposals older than `before` (an id keyset). */
export function olderProposalsUrl(before: number): string {
  return `${HOUSEKEEPING_PATH}?before=${before}`;
}
