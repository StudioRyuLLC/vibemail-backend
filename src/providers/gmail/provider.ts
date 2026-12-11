import type { GmailAuth } from './auth';
import { GmailSession } from './session';

/** Builds a Gmail session for a stored user. All Gmail calls go through the OAuth 2 client. */
export function createSessionFactory(auth: Pick<GmailAuth, 'clientForUser'>, pubsubTopic?: string) {
  return async (userId: string): Promise<GmailSession> =>
    new GmailSession(await auth.clientForUser(userId), { pubsubTopic });
}

export type SessionFactory = ReturnType<typeof createSessionFactory>;
