import type { UserRepository } from '../db/users';
import { errorResult } from '../middleware/errors';
import type { HandlerRequest, HandlerResult } from '../middleware/http';
import { parseBearer } from '../middleware/jwt';
import { secretsMatch } from '../middleware/secret';
import { ProviderError, type MailProviderSession } from '../types/provider';

export type RenewWatchDeps = {
  /** CRON_SECRET */
  cronSecret: string | undefined;
  users: UserRepository;
  sessionFor: (userId: string) => Promise<Pick<MailProviderSession, 'startNotifications'>>;
  onError?: (err: Error) => void;
};

/**
 * GET /api/cron/renew-watch (CONTRACT.md 4.6). Re-registers users.watch for every
 * user, storing the new expiry. A user with a dead refresh token is flagged and
 * skipped; one user's failure never stops the rest. Never changes gmail_history_id.
 */
export function createRenewWatchHandler(deps: RenewWatchDeps) {
  const onError = deps.onError ?? (() => undefined);

  return async function handle(req: HandlerRequest): Promise<HandlerResult> {
    if (!secretsMatch(parseBearer(req.headers?.authorization), deps.cronSecret)) {
      return errorResult('UNAUTHENTICATED', 'Invalid cron credentials.');
    }

    let renewed = 0;
    let failed = 0;
    for (const userId of await deps.users.listActiveUserIds()) {
      try {
        const session = await deps.sessionFor(userId);
        const { expiresAt } = await session.startNotifications();
        await deps.users.setWatch(userId, { expiration: expiresAt });
        renewed += 1;
      } catch (err) {
        failed += 1;
        if (err instanceof ProviderError && err.kind === 'reauth_required') {
          await deps.users.setNeedsReauth(userId, true).catch(() => undefined);
        } else {
          onError(err instanceof Error ? err : new Error('watch renewal failed'));
        }
      }
    }
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { renewed, failed } };
  };
}
