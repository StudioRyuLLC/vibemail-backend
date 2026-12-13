import { z } from 'zod';
import type { UserRepository } from '../db/users';
import { errorResult } from '../middleware/errors';
import type { HandlerRequest, HandlerResult } from '../middleware/http';
import { secretsMatch } from '../middleware/secret';
import { applyChanges, runInitialSync, type SyncDb } from '../sync';
import { ProviderError, type MailProviderSession } from '../types/provider';

const pushBody = z.object({ message: z.object({ data: z.string().min(1) }) });
const notification = z.object({
  emailAddress: z.string().min(1),
  historyId: z.string().regex(/^\d+$/),
});

/** A whole-number historyId, matched in the raw text so no digit is lost to JSON.parse. */
const NUMERIC_HISTORY_ID = /("historyId"\s*:\s*)(\d+)(?=\s*[,}])/g;
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

type HistoryIdType = 'string' | 'number' | 'missing' | 'other' | 'unknown';

export type DecodedNotification =
  | { ok: true; emailAddress: string; historyId: string; historyIdType: HistoryIdType }
  | {
      ok: false;
      reason: 'body_missing' | 'envelope_invalid' | 'base64_invalid' | 'json_invalid' | 'schema_invalid';
      historyIdType: HistoryIdType;
      /** Names of our own schema fields that failed. Never values. */
      fields: string[];
    };

function typeOfHistoryId(json: unknown, wasNumeric: boolean): HistoryIdType {
  if (wasNumeric) return 'number';
  if (typeof json !== 'object' || json === null) return 'unknown';
  if (!('historyId' in json)) return 'missing';
  const { historyId } = json;
  return typeof historyId === 'string' ? 'string' : typeof historyId === 'number' ? 'number' : 'other';
}

/** Decodes a Pub/Sub push body. Failures carry categories only, safe to log. */
export function decodeNotification(body: unknown): DecodedNotification {
  const fail = (
    reason: Extract<DecodedNotification, { ok: false }>['reason'],
    historyIdType: HistoryIdType = 'unknown',
    fields: string[] = [],
  ): DecodedNotification => ({ ok: false, reason, historyIdType, fields });

  if (body === undefined) return fail('body_missing');
  const envelope = pushBody.safeParse(body);
  if (!envelope.success) return fail('envelope_invalid');

  const { data } = envelope.data.message;
  const text = Buffer.from(data, 'base64url').toString('utf8');
  const quoted = text.replace(NUMERIC_HISTORY_ID, '$1"$2"');
  let json: unknown;
  try {
    json = JSON.parse(quoted);
  } catch {
    // The parser's message can quote the input, so it is dropped.
    return fail(BASE64.test(data) ? 'json_invalid' : 'base64_invalid');
  }

  const historyIdType = typeOfHistoryId(json, quoted !== text);
  const result = notification.safeParse(json);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join('.') || 'root');
    return fail('schema_invalid', historyIdType, fields);
  }
  return { ok: true, ...result.data, historyIdType };
}

function contentTypeOf(req: HandlerRequest): 'json' | 'other' | 'absent' {
  const value = req.headers?.['content-type'];
  if (!value) return 'absent';
  return /^application\/([\w.-]+\+)?json/i.test(value) ? 'json' : 'other';
}

export type WebhookDeps = {
  /** GOOGLE_PUBSUB_VERIFICATION_TOKEN */
  verificationToken: string | undefined;
  users: Pick<UserRepository, 'getByEmail'>;
  db: SyncDb;
  sessionFor: (userId: string) => Promise<MailProviderSession>;
  /** Receives short reasons only. Never pass it the request URL, query or tokens. */
  onError?: (err: Error) => void;
  /** Same rule: categories only. */
  onInfo?: (line: string) => void;
};

const ack = (): HandlerResult => ({ status: 204, headers: {} });

/**
 * POST /webhook/gmail. 204 when applied (also for an unknown user, an empty
 * delta or an undecodable notification, so Pub/Sub does not retry), 401 for a
 * missing or wrong token, 500 on a processing failure so Pub/Sub retries.
 */
export function createGmailWebhook(deps: WebhookDeps) {
  const onError = deps.onError ?? (() => undefined);

  const onInfo = deps.onInfo ?? (() => undefined);

  return async function handle(req: HandlerRequest): Promise<HandlerResult> {
    if (!secretsMatch(req.query.token, deps.verificationToken)) {
      return errorResult('UNAUTHENTICATED', 'Invalid webhook token.');
    }

    const decoded = decodeNotification(req.body);
    const bodySource = req.bodySource ?? 'unknown';
    if (!decoded.ok) {
      // A poison message can never succeed, so acknowledge it instead of retrying forever.
      const fields = decoded.fields.length ? ` fields=${decoded.fields.join(',')}` : '';
      onError(
        new Error(
          `undecodable notification reason=${decoded.reason} bodySource=${bodySource}` +
            ` contentType=${contentTypeOf(req)} historyIdType=${decoded.historyIdType}${fields}`,
        ),
      );
      return ack();
    }
    onInfo(`decoded notification historyIdType=${decoded.historyIdType} bodySource=${bodySource}`);

    try {
      const user = await deps.users.getByEmail(decoded.emailAddress);
      if (!user) return ack();

      const session = await deps.sessionFor(user.id);
      const resync = () =>
        runInitialSync({ userId: user.id, session, db: deps.db });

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

      await applyChanges(user.id, changes, deps.db);
      return ack();
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'reauth_required') {
        // Retrying cannot help until the user logs in again.
        onError(new Error('user needs to re-authenticate'));
        return ack();
      }
      onError(err instanceof Error ? err : new Error('webhook failed'));
      return errorResult('INTERNAL_ERROR', 'Could not process the notification.');
    }
  };
}
