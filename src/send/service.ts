import type { MessageRepository } from '../db/messages';
import type { Message } from '../types/message';
import type { MailProviderSession, SendInput } from '../types/provider';

type Deps<S extends keyof MailProviderSession> = {
  userId: string;
  session: Pick<MailProviderSession, S>;
  messages: Pick<MessageRepository, 'upsertMany'>;
};

/**
 * Send write-through: Gmail sends, the sent message is fetched and upserted, and
 * it is returned. The result of the user's own action, not a poll.
 */
export async function sendMessage({ userId, session, messages, input }: Deps<'send'> & { input: SendInput }): Promise<Message> {
  const sent = await session.send(input);
  await messages.upsertMany(userId, [sent]);
  return sent;
}

/** Mark-as-read write-through. Idempotent: an already-read message succeeds. */
export async function markRead({ userId, session, messages, id }: Deps<'setRead'> & { id: string }): Promise<Message> {
  const updated = await session.setRead(id, true);
  await messages.upsertMany(userId, [updated]);
  return updated;
}
