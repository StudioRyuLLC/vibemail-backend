import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createDbFromRepositories } from '../../src/db';
import { createRenewWatchHandler } from '../../src/cron/renew-watch';
import { ConfigError } from '../../src/types/config-error';
import { issueJwt } from '../../src/middleware/jwt';
import { createMessageHandlers } from '../../src/middleware/messages';
import { createOAuthHandlers } from '../../src/providers/gmail/oauth-handlers';
import { ProviderError, type MailProviderSession } from '../../src/types/provider';
import { createGmailWebhook } from '../../src/webhook/gmail-webhook';
import { fakeMessages, fakeUsers, makeUser } from '../helpers/fakes';
import { makeMessage } from '../helpers/messages';
import { withVercelBody } from '../helpers/vercel-request';

const SECRET = 'integration-secret-that-is-at-least-32-chars';
const WEBHOOK_TOKEN = 'hook-token';
const CRON_SECRET = 'cron-token';
process.env.JWT_SECRET = SECRET;

const stored = fakeMessages();
const users = fakeUsers([makeUser()]);
const session: Partial<Record<keyof MailProviderSession, jest.Mock>> = {};
const listSpy = jest.fn();
let sessionError: Error | undefined;
let mockBeginError: Error | undefined;

jest.mock('../../src/providers/gmail/wire', () => ({
  getMessageHandlers: () =>
    createMessageHandlers({
      messages: { list: listSpy },
      db: createDbFromRepositories(users.repo, stored.repo),
      sessionFor: async () => {
        if (sessionError) throw sessionError;
        return session as unknown as MailProviderSession;
      },
    }),
  getWebhook: () =>
    createGmailWebhook({
      verificationToken: WEBHOOK_TOKEN,
      users: users.repo,
      db: createDbFromRepositories(users.repo, stored.repo),
      sessionFor: async () => session as unknown as MailProviderSession,
    }),
  getRenewWatch: () =>
    createRenewWatchHandler({
      cronSecret: CRON_SECRET,
      users: users.repo,
      sessionFor: async () => ({ startNotifications: async () => ({ expiresAt: new Date(0), syncCursor: null }) }),
    }),
  getOAuthHandlers: () =>
    createOAuthHandlers({
      auth: {
        initiateOAuth: (state = 'generated') => {
          if (mockBeginError) throw mockBeginError;
          return { url: `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`, state };
        },
        handleCallback: async () => ({ id: 'user-1' }) as never,
      },
      frontendUrl: 'http://localhost:3001',
      secureCookie: false,
      generateState: () => 'fixed-state',
    }),
}));

type Entry = { default: (req: IncomingMessage, res: ServerResponse) => Promise<void> };
const serve = async (load: Promise<Entry>) => request(createServer((await load).default));

const entries = {
  list: () => serve(import('../../api/v1/messages/index')),
  send: () => serve(import('../../api/v1/messages/send')),
  read: () => serve(import('../../api/v1/messages/[id]/read')),
  webhook: () => serve(import('../../api/webhook/gmail')),
  cron: () => serve(import('../../api/cron/renew-watch')),
  begin: () => serve(import('../../api/v1/auth/google/index')),
  callback: () => serve(import('../../api/v1/auth/google/callback')),
};

const bearer = () => `Bearer ${issueJwt('user-1')}`;
const sendBody = { to: ['b@example.com'], subject: 'Hi', body: 'Hello' };
const expectEnvelope = (res: request.Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({ error: expect.objectContaining({ code, message: expect.any(String) }) });
};

beforeEach(() => {
  sessionError = undefined;
  mockBeginError = undefined;
  listSpy.mockReset().mockResolvedValue({ messages: [makeMessage('m1', '2026-01-01T00:00:00.000Z')], nextCursor: null });
  session.send = jest.fn().mockResolvedValue(makeMessage('sent1', '2026-01-02T00:00:00.000Z'));
  session.setRead = jest.fn().mockResolvedValue({ ...makeMessage('m1', '2026-01-01T00:00:00.000Z'), isRead: true });
  session.getChanges = jest.fn().mockResolvedValue({ upserted: [], deletedIds: [], newCursor: '2' });
});

const expired = () => jwt.sign({}, SECRET, { algorithm: 'HS256', subject: 'user-1', expiresIn: -60 });
const badSig = () => jwt.sign({}, 'another-secret-another-secret-another', { algorithm: 'HS256', subject: 'user-1', expiresIn: 60 });

describe.each([
  ['GET /api/v1/messages', 'list', 'get', '/api/v1/messages'],
  ['POST /api/v1/messages/send', 'send', 'post', '/api/v1/messages/send'],
  ['POST /api/v1/messages/:id/read', 'read', 'post', '/api/v1/messages/m1/read'],
] as const)('%s authentication', (_name, entry, method, path) => {
  it.each([
    ['a missing token', undefined],
    ['a malformed header', 'Token abc'],
    ['garbage', 'Bearer not-a-jwt'],
    ['a bad signature', `Bearer ${badSig()}`],
    ['an expired token', `Bearer ${expired()}`],
  ])('rejects %s with UNAUTHENTICATED', async (_label, header) => {
    const agent = await entries[entry]();
    const req = agent[method](path);
    const res = await (header ? req.set('Authorization', header) : req);
    expectEnvelope(res, 401, 'UNAUTHENTICATED');
  });
});

describe('GET /api/v1/messages', () => {
  it('returns the page with defaults, reading Postgres only', async () => {
    const res = await (await entries.list()).get('/api/v1/messages').set('Authorization', bearer());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ messages: [expect.objectContaining({ id: 'm1' })], nextCursor: null });
    expect(listSpy).toHaveBeenCalledWith('user-1', { label: 'INBOX', limit: 25 });
  });

  it('passes label, limit and cursor through', async () => {
    const cursor = Buffer.from(JSON.stringify(['2026-01-01T00:00:00.000Z', 'abc'])).toString('base64url');
    await (await entries.list()).get(`/api/v1/messages?label=SENT&limit=100&cursor=${cursor}`).set('Authorization', bearer());
    expect(listSpy).toHaveBeenCalledWith('user-1', { label: 'SENT', limit: 100, cursor });
  });

  it.each([['limit=0'], ['limit=101'], ['limit=abc'], ['limit=1.5'], ['label='], ['cursor=bad']])('rejects %s with VALIDATION_FAILED', async (query) => {
    const res = await (await entries.list()).get(`/api/v1/messages?${query}`).set('Authorization', bearer());
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('answers a database failure with INTERNAL_ERROR', async () => {
    listSpy.mockRejectedValue(new Error('db password=hunter2'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await (await entries.list()).get('/api/v1/messages').set('Authorization', bearer());
    spy.mockRestore();
    expectEnvelope(res, 500, 'INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('rejects other methods with a 405 envelope', async () => {
    expectEnvelope(await (await entries.list()).post('/api/v1/messages').set('Authorization', bearer()), 405, 'METHOD_NOT_ALLOWED');
  });
});

describe('POST /api/v1/messages/send', () => {
  const post = async (body: unknown) =>
    (await entries.send()).post('/api/v1/messages/send').set('Authorization', bearer()).send(body as object);

  it('sends and returns 201 with the stored message', async () => {
    const res = await post({ ...sendBody, cc: ['c@example.com'], threadId: 't1', inReplyTo: '<a@b>' });
    expect(res.status).toBe(201);
    expect(res.body.id).toBe('sent1');
    expect(session.send).toHaveBeenCalledWith({ to: ['b@example.com'], cc: ['c@example.com'], subject: 'Hi', body: 'Hello', bodyFormat: 'text', threadId: 't1', inReplyTo: '<a@b>' });
    const lastUpsert = stored.log.upserts[stored.log.upserts.length - 1]!;
    expect(lastUpsert.map((m) => m.id)).toEqual(['sent1']);
  });

  it.each([
    ['empty to', { ...sendBody, to: [] }],
    ['bad address', { ...sendBody, to: ['nope'] }],
    ['missing to', { subject: 'Hi', body: 'x' }],
    ['empty body', { ...sendBody, body: '' }],
    ['bad bodyFormat', { ...sendBody, bodyFormat: 'markdown' }],
    ['header injection in subject', { ...sendBody, subject: 'a\r\nBcc: evil@example.com' }],
    ['non-object body', 'text'],
  ])('rejects %s with VALIDATION_FAILED', async (_name, body) => {
    expectEnvelope(await post(body), 400, 'VALIDATION_FAILED');
    expect(session.send).not.toHaveBeenCalled();
  });

  it('rejects invalid JSON with VALIDATION_FAILED', async () => {
    const res = await (await entries.send()).post('/api/v1/messages/send').set('Authorization', bearer()).set('Content-Type', 'application/json').send('{oops');
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
  });

  it.each([
    ['rejected', new ProviderError('rejected', 'x'), 422, 'SEND_REJECTED'],
    ['reauth_required', new ProviderError('reauth_required', 'x'), 401, 'GMAIL_REAUTH_REQUIRED'],
    ['upstream', new ProviderError('upstream', 'x'), 502, 'GMAIL_UPSTREAM_ERROR'],
  ])('maps a provider %s failure to its contract error', async (_kind, error, status, code) => {
    (session.send as jest.Mock).mockRejectedValue(error);
    expectEnvelope(await post(sendBody), status, code);
  });

  it('maps a rate limit to 429 with retryAfterSeconds', async () => {
    (session.send as jest.Mock).mockRejectedValue(new ProviderError('rate_limited', 'x', 42));
    const res = await post(sendBody);
    expectEnvelope(res, 429, 'GMAIL_RATE_LIMITED');
    expect(res.body.error.retryAfterSeconds).toBe(42);
    expect(res.headers['retry-after']).toBe('42');
  });

  it('reports a user who must log in again before sending', async () => {
    sessionError = new ProviderError('reauth_required', 'x');
    expectEnvelope(await post(sendBody), 401, 'GMAIL_REAUTH_REQUIRED');
  });
});

describe('POST /api/v1/messages/:id/read', () => {
  const post = async (id: string) =>
    (await entries.read()).post(`/api/v1/messages/${id}/read`).set('Authorization', bearer());

  it('marks the message read and returns it', async () => {
    const res = await post('m1');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'm1', isRead: true });
    expect(session.setRead).toHaveBeenCalledWith('m1', true);
  });

  it('returns MESSAGE_NOT_FOUND when Gmail has no such message', async () => {
    (session.setRead as jest.Mock).mockRejectedValue(new ProviderError('not_found', 'x'));
    expectEnvelope(await post('missing'), 404, 'MESSAGE_NOT_FOUND');
  });

  it('rejects an id with unexpected characters', async () => {
    expectEnvelope(await post('a%20b'), 400, 'VALIDATION_FAILED');
  });

  it.each([['rate_limited', 429, 'GMAIL_RATE_LIMITED'], ['upstream', 502, 'GMAIL_UPSTREAM_ERROR'], ['reauth_required', 401, 'GMAIL_REAUTH_REQUIRED']] as const)(
    'maps %s',
    async (kind, status, code) => {
      (session.setRead as jest.Mock).mockRejectedValue(new ProviderError(kind, 'x', 5));
      expectEnvelope(await post('m1'), status, code);
    },
  );
});

describe('POST /webhook/gmail (api/webhook/gmail)', () => {
  const data = Buffer.from(JSON.stringify({ emailAddress: 'a@example.com', historyId: '120' })).toString('base64url');
  const body = { message: { data, messageId: '1' }, subscription: 's' };

  it('is not under /api/v1 and needs no bearer token, only the shared token', async () => {
    const res = await (await entries.webhook()).post(`/webhook/gmail?token=${WEBHOOK_TOKEN}`).send(body);
    expect(res.status).toBe(204);
    expect(session.getChanges).toHaveBeenCalledWith('100');
  });

  it.each([['', 'a missing token'], ['?token=wrong', 'a wrong token']])('rejects %s with 401 and the envelope', async (query) => {
    const res = await (await entries.webhook()).post(`/webhook/gmail${query}`).send(body);
    expectEnvelope(res, 401, 'UNAUTHENTICATED');
    expect(session.getChanges).not.toHaveBeenCalled();
  });

  it('answers a processing failure with 500 and the envelope', async () => {
    (session.getChanges as jest.Mock).mockRejectedValue(new ProviderError('upstream', 'x'));
    expectEnvelope(await (await entries.webhook()).post(`/webhook/gmail?token=${WEBHOOK_TOKEN}`).send(body), 500, 'INTERNAL_ERROR');
  });
});

describe('request bodies already read by the Vercel platform', () => {
  const vercel = async (load: Promise<Entry>) => request(createServer(withVercelBody((await load).default)));
  const webhook = () => vercel(import('../../api/webhook/gmail'));
  const send = () => vercel(import('../../api/v1/messages/send'));
  const push = (notification: string) => ({
    message: { data: Buffer.from(notification).toString('base64url'), messageId: '1' },
    subscription: 's',
  });

  it.each([
    ['a string historyId', '{"emailAddress":"a@example.com","historyId":"120"}'],
    ['a numeric historyId', '{"emailAddress":"a@example.com","historyId":120}'],
  ])('webhook applies a notification with %s', async (_label, notification) => {
    const res = await (await webhook()).post(`/webhook/gmail?token=${WEBHOOK_TOKEN}`).send(push(notification));
    expect(res.status).toBe(204);
    expect(session.getChanges).toHaveBeenCalledWith('100');
  });

  it('send still sends the message', async () => {
    const res = await (await send()).post('/api/v1/messages/send').set('Authorization', bearer()).send(sendBody);
    expect(res.status).toBe(201);
    expect(session.send).toHaveBeenCalledWith(expect.objectContaining({ subject: 'Hi', body: 'Hello' }));
  });

  it('send answers invalid JSON with VALIDATION_FAILED', async () => {
    const res = await (await send()).post('/api/v1/messages/send').set('Authorization', bearer()).set('Content-Type', 'application/json').send('{oops');
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
  });

  it('send rejects a body over 1 MB', async () => {
    const res = await (await send()).post('/api/v1/messages/send').set('Authorization', bearer()).send({ ...sendBody, body: 'x'.repeat(1024 * 1024) });
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
    expect(session.send).not.toHaveBeenCalled();
  });
});

describe('OAuth routes', () => {
  it('begin login redirects to Google with a state cookie', async () => {
    const res = await (await entries.begin()).get('/api/v1/auth/google');
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('state=fixed-state');
  });

  it('the callback needs no bearer token and reports failures as redirects, never JSON', async () => {
    const res = await (await entries.callback()).get('/api/v1/auth/google/callback?code=c&state=wrong');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://localhost:3001/login?error=invalid_state');
    expect(res.body).toEqual({});
  });

  it('the callback issues the JWT in the URL fragment on success', async () => {
    const res = await (await entries.callback()).get('/api/v1/auth/google/callback?code=c&state=fixed-state').set('Cookie', 'vm_oauth_state=fixed-state');
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^http:\/\/localhost:3001\/inbox#token=.+/);
  });
});

describe('GET /api/cron/renew-watch', () => {
  it('rejects a missing or wrong secret with the envelope', async () => {
    expectEnvelope(await (await entries.cron()).get('/api/cron/renew-watch'), 401, 'UNAUTHENTICATED');
    expectEnvelope(await (await entries.cron()).get('/api/cron/renew-watch').set('Authorization', 'Bearer nope'), 401, 'UNAUTHENTICATED');
  });

  it('renews with the cron secret', async () => {
    const res = await (await entries.cron()).get('/api/cron/renew-watch').set('Authorization', `Bearer ${CRON_SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ renewed: 1, failed: 0 });
  });
});

describe('GET /api/v1/auth/google errors', () => {
  it('answers 500 CONFIG_ERROR in the envelope when initiating OAuth hits a configuration error', async () => {
    mockBeginError = new ConfigError('GOOGLE_CLIENT_ID is not set');
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await (await entries.begin()).get('/api/v1/auth/google');
    expectEnvelope(res, 500, 'CONFIG_ERROR');
    expect(res.body.error.message).not.toContain('GOOGLE_CLIENT_ID');
    expect(res.headers.location).toBeUndefined();
    log.mockRestore();
  });

  it('keeps INTERNAL_ERROR for any other failure', async () => {
    mockBeginError = new Error('boom');
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expectEnvelope(await (await entries.begin()).get('/api/v1/auth/google'), 500, 'INTERNAL_ERROR');
    log.mockRestore();
  });

  it('answers 405 METHOD_NOT_ALLOWED with Allow: GET for POST', async () => {
    const res = await (await entries.begin()).post('/api/v1/auth/google');
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
  });
});
