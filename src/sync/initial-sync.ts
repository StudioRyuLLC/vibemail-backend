import type { MessageRepository } from '../db/messages';
import type { UserRepository } from '../db/users';
import { INBOX, type MailProviderSession } from '../types/provider';

export const INITIAL_SYNC_LIMIT = 50;

export type InitialSyncDeps = {
  userId: string;
  session: Pick<MailProviderSession, 'getProfile' | 'listMessages'>;
  users: Pick<UserRepository, 'setHistoryId'>;
  messages: Pick<MessageRepository, 'upsertMany'>;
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
  users,
  messages,
  limit = INITIAL_SYNC_LIMIT,
}: InitialSyncDeps): Promise<{ stored: number }> {
  const profile = await session.getProfile();
  await users.setHistoryId(userId, profile.syncCursor);

  const { messages: recent } = await session.listMessages({ label: INBOX, limit });
  await messages.upsertMany(userId, recent);
  return { stored: recent.length };
}
