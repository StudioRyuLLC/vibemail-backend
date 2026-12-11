import { z } from 'zod';
import type { MessageRepository } from '../db/messages';
import type { UserRepository } from '../db/users';
import { errorResult } from '../middleware/errors';
import type { HandlerRequest, HandlerResult } from '../middleware/http';
import { secretsMatch } from '../middleware/secret';
import { runInitialSync } from '../sync/initial-sync';
import { ProviderError, type MailProviderSession } from '../types/provider';

const pushBody = z.object({ message: z.object({ data: z.string().min(1) }) });
const notification = z.object({ emailAddress: z.string().min(1), historyId: z.string().min(1) });

export type WebhookDeps = {
  /** GOOGLE_PUBSUB_VERIFICATION_TOKEN */
  verificationToken: string | undefined;
  users: UserRepository;
  messages: MessageRepository;
  sessionFor: (userId: string) => Promise<MailProviderSession>;
  /** Receives short reasons only. Never pass it the request URL, query or tokens. */
  onError?: (err: Error) => void;
};

const ack = (): HandlerResult => ({ status: 204, headers: {} });

/**
 * POST /webhook/gmail. 204 when applied (also for an unknown user, an empty
 * delta or an undecodable notification, so Pub/Sub does not retry), 401 for a
 * missing or wrong token, 500 on a processing failure so Pub/Sub retries.
 */
export function createGmailWebhook(deps: WebhookDeps) {
  const onError = deps.onError ?? (() => undefined);

  return async function handle(req: HandlerRequest): Promise<HandlerResult> {
    if (!secretsMatch(req.query.token, deps.verificationToken)) {
      return errorResult('UNAUTHENTICATED', 'Invalid webhook token.');
    }

    const parsed = pushBody.safeParse(req.body);
    let decoded: z.infer<typeof notification>;
    try {
      if (!parsed.success) throw new Error('push body has no message.data');
      const json: unknown = JSON.parse(Buffer.from(parsed.data.message.data, 'base64url').toString('utf8'));
      decoded = notification.parse(json);
    } catch {
      // A poison message can never succeed, so acknowledge it instead of retrying forever.
      onError(new Error('webhook: undecodable notification'));
      return ack();
    }

    try {
      const user = await deps.users.getByEmail(decoded.emailAddress);
      if (!user) return ack();

      const session = await deps.sessionFor(user.id);
      const resync = () =>
        runInitialSync({ userId: user.id, session, users: deps.users, messages: deps.messages });

      if (!user.gmail_history_id) {
        await resync();
        return ack();
      }

      let changes;
      try {
        changes = await session.getChanges(user.gmail_history_id);
      } catch (err) {
        if (err instanceof ProviderError && err.kind === 'cursor_expired') {
          await resync();
          return ack();
        }
        throw err;
      }

      await deps.messages.upsertMany(user.id, changes.upserted);
      await deps.messages.deleteMany(user.id, changes.deletedIds);
      await deps.users.setHistoryId(user.id, changes.newCursor);
      return ack();
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'reauth_required') {
        // Retrying cannot help until the user logs in again.
        onError(new Error('webhook: user needs to re-authenticate'));
        return ack();
      }
      onError(err instanceof Error ? err : new Error('webhook failed'));
      return errorResult('INTERNAL_ERROR', 'Could not process the notification.');
    }
  };
}
