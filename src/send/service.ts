import type { Db } from '../db';
import type { Message } from '../types/message';
import type { MailProviderSession, SendInput } from '../types/provider';

type Deps<S extends keyof MailProviderSession> = {
  userId: string;
  session: Pick<MailProviderSession, S>;
  db: Pick<Db, 'upsertMessage'>;
};

/**
 * Send write-through: Gmail sends, the sent message is fetched and upserted, and
 * it is returned. The result of the user's own action, not a poll.
 */
export async function sendMessage({ userId, session, db, input }: Deps<'send'> & { input: SendInput }): Promise<Message> {
  const sent = await session.send(input);
  await db.upsertMessage(userId, sent);
  return sent;
}

/** Mark-as-read write-through. Idempotent: an already-read message succeeds. */
export async function markRead({ userId, session, db, id }: Deps<'setRead'> & { id: string }): Promise<Message> {
  const updated = await session.setRead(id, true);
  await db.upsertMessage(userId, updated);
  return updated;
}
