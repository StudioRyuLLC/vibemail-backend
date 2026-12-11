import type { SyncDb } from './index';
import { INBOX, type MailProviderSession } from '../types/provider';

export const INITIAL_SYNC_LIMIT = 50;

export type InitialSyncDeps = {
  userId: string;
  session: Pick<MailProviderSession, 'getProfile' | 'listMessages'>;
  db: Pick<SyncDb, 'upsertMessage' | 'updateHistoryId'>;
  limit?: number;
};

/**
 * One-time onboarding import: record the current sync cursor first so no change
 * between the two steps is missed, then store the most recent inbox messages.
 * Not polling: it runs once at login, and again only as webhook recovery.
 */
export async function runInitialSync({
  userId,
  session,
  db,
  limit = INITIAL_SYNC_LIMIT,
}: InitialSyncDeps): Promise<{ stored: number }> {
  const profile = await session.getProfile();
  await db.updateHistoryId(userId, profile.syncCursor);

  const { messages: recent } = await session.listMessages({ label: INBOX, limit });
  await db.upsertMessage(userId, recent);
  return { stored: recent.length };
}
