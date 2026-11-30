import type { Queryable } from '../../src/db/client';
import { stylingSession } from '../../src/db/schema';

/**
 * A styling session of the owner's for a spec's raw need inserts: every
 * option_group names one (#1359, NOT NULL since drizzle/0080). Open, each
 * with its own title (the open-title index allows one per owner and
 * title). Not synced, so no asFixture.
 */
let made = 0;
export async function openSession(
  db: Queryable,
  ownerId: number,
  title = `Spec session ${++made}`,
): Promise<number> {
  const [row] = await db
    .insert(stylingSession)
    .values({ ownerId, title })
    .returning({ id: stylingSession.id });
  return row.id;
}
