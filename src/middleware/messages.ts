import { z } from 'zod';
import { InvalidCursorError, decodeCursor } from '../db/cursor';
import type { Db } from '../db';
import type { MessageRepository } from '../db/messages';
import { markRead, sendMessage } from '../send/service';
import type { MailProviderSession } from '../types/provider';
import { ProviderError } from '../types/provider';
import { withAuth } from './auth';
import { errorResult, providerErrorResult } from './errors';
import type { HandlerRequest, HandlerResult } from './http';

const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;
const noControl = z.string().regex(NO_CONTROL, 'must not contain control characters');

const listQuery = z.object({
  label: z.string().min(1).default('INBOX'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).optional(),
});

const sendBody = z.object({
  to: z.array(z.email()).min(1),
  cc: z.array(z.email()).optional(),
  bcc: z.array(z.email()).optional(),
  subject: noControl,
  body: z.string().min(1),
  bodyFormat: z.enum(['text', 'html']).default('text'),
  threadId: noControl.min(1).optional(),
  inReplyTo: noControl.min(1).optional(),
});

const messageId = z.string().regex(/^[A-Za-z0-9_-]+$/);

function invalid(error: z.ZodError): HandlerResult {
  const issue = error.issues[0];
  const where = issue?.path.join('.') || 'request';
  return errorResult('VALIDATION_FAILED', `${where}: ${issue?.message ?? 'invalid'}`);
}

export type MessageHandlerDeps = {
  /** Reads only. Every write goes through db. */
  messages: Pick<MessageRepository, 'list'>;
  db: Pick<Db, 'upsertMessage'>;
  sessionFor: (userId: string) => Promise<MailProviderSession>;
  jwtSecret?: string;
};

const ok = (status: number, body: unknown): HandlerResult => ({
  status,
  headers: { 'Cache-Control': 'no-store' },
  body,
});

/** The three bearer-authenticated endpoints under /api/v1/messages. */
export function createMessageHandlers(deps: MessageHandlerDeps) {
  const guard = (handler: (req: HandlerRequest, userId: string) => Promise<HandlerResult>) =>
    withAuth(async (req, userId) => {
      try {
        return await handler(req, userId);
      } catch (err) {
        if (err instanceof ProviderError) return providerErrorResult(err);
        throw err;
      }
    }, deps.jwtSecret);

  return {
    /** GET /api/v1/messages: reads Postgres only, never Gmail. */
    list: guard(async (req, userId) => {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) return invalid(parsed.error);
      try {
        if (parsed.data.cursor) decodeCursor(parsed.data.cursor);
        return ok(200, await deps.messages.list(userId, parsed.data));
      } catch (err) {
        if (err instanceof InvalidCursorError) {
          return errorResult('VALIDATION_FAILED', 'cursor: malformed');
        }
        throw err;
      }
    }),

    /** POST /api/v1/messages/send */
    send: guard(async (req, userId) => {
      const parsed = sendBody.safeParse(req.body);
      if (!parsed.success) return invalid(parsed.error);
      const { cc, bcc, threadId, inReplyTo, ...rest } = parsed.data;
      const message = await sendMessage({
        userId,
        session: await deps.sessionFor(userId),
        db: deps.db,
        input: {
          ...rest,
          ...(cc ? { cc } : {}),
          ...(bcc ? { bcc } : {}),
          ...(threadId ? { threadId } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
        },
      });
      return ok(201, message);
    }),

    /** POST /api/v1/messages/:id/read */
    read: guard(async (req, userId) => {
      const id = messageId.safeParse(req.params?.id);
      if (!id.success) return errorResult('VALIDATION_FAILED', 'id: invalid message id');
      const message = await markRead({
        userId,
        session: await deps.sessionFor(userId),
        db: deps.db,
        id: id.data,
      });
      return ok(200, message);
    }),
  };
}
