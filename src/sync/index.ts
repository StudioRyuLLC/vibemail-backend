import type { Db } from '../db';
import type { ChangeSet } from '../types/provider';

export { INITIAL_SYNC_LIMIT, runInitialSync } from './initial-sync';

/** The database-layer functions the sync code is allowed to call. It never touches Supabase itself. */
export type SyncDb = Pick<Db, 'upsertMessage' | 'deleteMessages' | 'updateHistoryId'>;

/**
 * Applies a Pub/Sub delta: normalised messages go through upsertMessage, removed ids
 * through deleteMessages, and the new history ID through updateHistoryId last, so a
 * failure part-way leaves the old cursor and Pub/Sub's retry replays the delta.
 */
export async function applyChanges(userId: string, changes: ChangeSet, db: SyncDb): Promise<void> {
  await db.upsertMessage(userId, changes.upserted);
  await db.deleteMessages(userId, changes.deletedIds);
  await db.updateHistoryId(userId, changes.newCursor);
}
