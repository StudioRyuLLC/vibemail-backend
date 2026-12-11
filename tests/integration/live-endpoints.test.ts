import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createRenewWatchHandler } from '../../src/cron/renew-watch';
import type { MessageRepository } from '../../src/db/messages';
import type { UserRepository } from '../../src/db/users';
import { issueJwt } from '../../src/middleware/jwt';
import { createMessageHandlers } from '../../src/middleware/messages';
import { ProviderError } from '../../src/types/provider';
import { asSession, mockSession, type MockSession } from '../helpers/live-session';
import { connectLive, TEST_PREFIX, type Live } from '../helpers/live-supabase';
import { makeMessage } from '../helpers/messages';

const SECRET = 'live-endpoints-secret-that-is-at-least-32-chars';
const CRON_SECRET = 'cron-secret-for-tests';
process.env.JWT_SECRET = SECRET;

const mockState: {
  live?: Live;
  session: MockSession;
  failList: boolean;
  /** Test user ids the renewal job may see (the dev database may hold real users). */
  cronUsers: string[];
  gmailCalls: number;
} = { session: mockSession(), failList: false, cronUsers: [], gmailCalls: 0 };

// Gmail (the session) is the only mock. Both repositories talk to the real Supabase instance.
jest.mock('../../src/providers/gmail/wire', () => ({
  getMessageHandlers: () => {
    const real: MessageRepository = mockState.live!.messages;
    return createMessageHandlers({
      messages: {
        upsertMany: (u, m) => real.upsertMany(u, m),
        list: async (u, q) => {
          if (mockState.failList) throw new Error('database unavailable');
          return real.list(u, q);
        },
      },
      sessionFor: async () => {
        mockState.gmailCalls += 1;
        return asSession(mockState.session);
      },
    });
  },
  getRenewWatch: () => {
    const real: UserRepository = mockState.live!.users;
    return createRenewWatchHandler({
      cronSecret: CRON_SECRET,
      users: { ...real, listActiveUserIds: async () => mockState.cronUsers },
      sessionFor: async () => asSession(mockState.session),
    });
  },
}));

type Entry = { default: (req: IncomingMessage, res: ServerResponse) => Promise<void> };
const serve = async (load: Promise<Entry>) => request(createServer((await load).default));
const entries = {
  list: () => serve(import('../../api/v1/messages/index')),
  send: () => serve(import('../../api/v1/messages/send')),
  read: () => serve(import('../../api/v1/messages/[id]/read')),
  cron: () => serve(import('../../api/cron/renew-watch')),
};

let live: Live;
let userId: string;
let otherUserId: string;
const bearer = (id = userId) => `Bearer ${issueJwt(id)}`;

const expectEnvelope = (res: request.Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(/application\/json/);
  expect(res.body).toEqual({ error: expect.objectContaining({ code, message: expect.any(String) }) });
};

beforeAll(async () => {
  live = await connectLive();
  mockState.live = live;
  userId = (await live.createUser()).id;
  otherUserId = (await live.createUser()).id;
});
afterAll(async () => {
  await live?.cleanup();
});
beforeEach(() => {
  mockState.session = mockSession();
  mockState.failList = false;
  mockState.gmailCalls = 0;
});

const at = (n: number) => new Date(1_760_000_000_000 + n * 60_000).toISOString();
const msg = (id: string, n: number, extra: Partial<ReturnType<typeof makeMessage>> = {}) => ({
  ...makeMessage(`${TEST_PREFIX}${id}`, at(n)),
  ...extra,
});
const rowIds = async (user: string) => {
  const { data } = await live.client.from('messages').select('id').eq('user_id', user).order('id');
  return (data ?? []).map((r: { id: string }) => r.id);
};

// ---------------------------------------------------------------------------
// UNAUTHENTICATED (401) on every bearer-authenticated endpoint
// ---------------------------------------------------------------------------
const expired = () => jwt.sign({}, SECRET, { algorithm: 'HS256', subject: 'x', expiresIn: -60 });
const badSig = () => jwt.sign({}, 'another-secret-another-secret-another', { algorithm: 'HS256', subject: 'x', expiresIn: 60 });

describe.each([
  ['GET /api/v1/messages', 'list', 'get', '/api/v1/messages'],
  ['POST /api/v1/messages/send', 'send', 'post', '/api/v1/messages/send'],
  ['POST /api/v1/messages/:id/read', 'read', 'post', '/api/v1/messages/abc/read'],
] as const)('%s: bearer authentication', (_name, entry, method, path) => {
  it.each([
    ['a missing token', undefined],
    ['a malformed header (wrong scheme)', 'Token abc'],
    ['a malformed token', 'Bearer not-a-jwt'],
    ['a badly signed token', () => `Bearer ${badSig()}`],
    ['an expired token', () => `Bearer ${expired()}`],
  ])('401 UNAUTHENTICATED for %s', async (_label, header) => {
    const agent = await entries[entry]();
    const req = agent[method](path);
    const value = typeof header === 'function' ? header() : header;
    const res = await (value ? req.set('Authorization', value) : req);
    expectEnvelope(res, 401, 'UNAUTHENTICATED');
    expect(mockState.gmailCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4.2 GET /api/v1/messages
// ---------------------------------------------------------------------------
describe('GET /api/v1/messages (4.2)', () => {
  beforeAll(async () => {
    await live.messages.upsertMany(userId, [
      msg('l1', 1),
      msg('l2', 2),
      msg('l3', 3, { labelIds: ['INBOX', 'UNREAD'], isRead: false }),
      msg('l4', 4),
      msg('sent1', 5, { labelIds: ['SENT'] }),
      msg('tie-a', 9),
      msg('tie-b', 9),
    ]);
    await live.messages.upsertMany(otherUserId, [msg('other', 20)]);
  });

  const list = async (qs = '', id = userId) =>
    (await entries.list()).get(`/api/v1/messages${qs}`).set('Authorization', bearer(id));

  it('200 returns the contract shape, newest first with id as the tie-breaker, from Postgres only', async () => {
    const res = await list();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ messages: expect.any(Array), nextCursor: null });
    const ids = res.body.messages.map((m: { id: string }) => m.id);
    expect(ids).toEqual(
      ['tie-b', 'tie-a', 'l4', 'l3', 'l2', 'l1'].map((s) => `${TEST_PREFIX}${s}`),
    );
    expect(res.body.messages[3]).toEqual({
      id: `${TEST_PREFIX}l3`,
      threadId: 't',
      historyId: '1',
      internalDate: at(3),
      subject: 's',
      from: 'a@x.com',
      to: ['b@x.com'],
      cc: [],
      bcc: [],
      rfcMessageId: null,
      inReplyTo: null,
      snippet: '',
      bodyText: null,
      bodyHtml: null,
      labelIds: ['INBOX', 'UNREAD'],
      isRead: false,
      sizeEstimate: 1,
      syncedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    expect(mockState.gmailCalls).toBe(0);
  });

  it('filters by label', async () => {
    const res = await list('?label=SENT');
    expect(res.body.messages.map((m: { id: string }) => m.id)).toEqual([`${TEST_PREFIX}sent1`]);
  });

  it('returns only the authenticated user\'s messages', async () => {
    const res = await list('', otherUserId);
    expect(res.body.messages.map((m: { id: string }) => m.id)).toEqual([`${TEST_PREFIX}other`]);
  });

  it('pages with an opaque cursor: strictly after the last row, no gaps, no repeats, null on the last page', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: request.Response = await list(`?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.messages.map((m: { id: string }) => m.id));
      cursor = res.body.nextCursor;
      pages += 1;
      if (cursor) expect(res.body.messages).toHaveLength(2);
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toEqual(['tie-b', 'tie-a', 'l4', 'l3', 'l2', 'l1'].map((s) => `${TEST_PREFIX}${s}`));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('has a null nextCursor when the page is exactly the remaining rows', async () => {
    expect((await list('?limit=6')).body.nextCursor).toBeNull();
    expect((await list('?limit=100')).body.nextCursor).toBeNull();
  });

  it.each([
    ['limit 0', '?limit=0'],
    ['limit 101', '?limit=101'],
    ['a non-integer limit', '?limit=abc'],
    ['a fractional limit', '?limit=2.5'],
    ['an empty label', '?label='],
    ['a malformed cursor', '?cursor=not-a-cursor'],
    ['a cursor with injected filter syntax', `?cursor=${Buffer.from('["2026-01-01T00:00:00Z","x),id.gt.(0"]').toString('base64url')}`],
  ])('400 VALIDATION_FAILED for %s', async (_label, qs) => {
    expectEnvelope(await list(qs), 400, 'VALIDATION_FAILED');
  });

  it('500 INTERNAL_ERROR when the database fails', async () => {
    mockState.failList = true;
    expectEnvelope(await list(), 500, 'INTERNAL_ERROR');
  });

  it('405 METHOD_NOT_ALLOWED with an Allow header for POST', async () => {
    const res = await (await entries.list()).post('/api/v1/messages').set('Authorization', bearer());
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
  });
});

// ---------------------------------------------------------------------------
// 4.3 POST /api/v1/messages/send
// ---------------------------------------------------------------------------
describe('POST /api/v1/messages/send (4.3)', () => {
  const body = { to: ['b@example.com'], subject: 'Hi', body: 'Hello' };
  const send = async (payload: unknown = body) =>
    (await entries.send()).post('/api/v1/messages/send').set('Authorization', bearer()).send(payload as object);

  it('201 returns the stored message and upserts it into Postgres', async () => {
    const sent = msg('sent-ok', 30, { labelIds: ['SENT'], bcc: ['hidden@example.com'] });
    mockState.session.send.mockResolvedValue(sent);

    const res = await send({ ...body, cc: ['c@example.com'], bcc: ['hidden@example.com'], bodyFormat: 'html', threadId: 'th1', inReplyTo: '<m@x>' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(sent);
    expect(mockState.session.send).toHaveBeenCalledWith({
      to: ['b@example.com'], cc: ['c@example.com'], bcc: ['hidden@example.com'], subject: 'Hi', body: 'Hello',
      bodyFormat: 'html', threadId: 'th1', inReplyTo: '<m@x>',
    });
    expect(await rowIds(userId)).toContain(`${TEST_PREFIX}sent-ok`);
    const { data } = await live.client.from('messages').select('bcc_addresses, label_ids').eq('user_id', userId).eq('id', `${TEST_PREFIX}sent-ok`).single();
    expect(data).toEqual({ bcc_addresses: ['hidden@example.com'], label_ids: ['SENT'] });
  });

  it('defaults bodyFormat to text', async () => {
    mockState.session.send.mockResolvedValue(msg('sent-text', 31));
    await send();
    expect(mockState.session.send).toHaveBeenCalledWith(expect.objectContaining({ bodyFormat: 'text' }));
  });

  it.each([
    ['an empty to list', { ...body, to: [] }],
    ['a missing to', { subject: 'Hi', body: 'Hello' }],
    ['a malformed address', { ...body, to: ['not-an-email'] }],
    ['a malformed cc address', { ...body, cc: ['nope'] }],
    ['an empty body', { ...body, body: '' }],
    ['a missing body', { to: body.to, subject: 'Hi' }],
    ['a bad bodyFormat', { ...body, bodyFormat: 'markdown' }],
    ['a subject with a header-injection newline', { ...body, subject: 'Hi\r\nBcc: evil@example.com' }],
  ])('400 VALIDATION_FAILED for %s', async (_label, payload) => {
    expectEnvelope(await send(payload), 400, 'VALIDATION_FAILED');
    expect(mockState.session.send).not.toHaveBeenCalled();
  });

  it('400 VALIDATION_FAILED for a body that is not JSON', async () => {
    const res = await (await entries.send())
      .post('/api/v1/messages/send')
      .set('Authorization', bearer())
      .set('Content-Type', 'application/json')
      .send('{not json');
    expectEnvelope(res, 400, 'VALIDATION_FAILED');
  });

  it.each([
    ['SEND_REJECTED', 422, new ProviderError('rejected', 'invalid recipient')],
    ['GMAIL_REAUTH_REQUIRED', 401, new ProviderError('reauth_required', 'login again')],
    ['GMAIL_UPSTREAM_ERROR', 502, new ProviderError('upstream', 'gmail 503')],
    ['INTERNAL_ERROR', 500, new Error('unexpected')],
  ])('%s (%i) when Gmail or the server fails', async (code, status, error) => {
    mockState.session.send.mockRejectedValue(error);
    expectEnvelope(await send(), status, code);
  });

  it('429 GMAIL_RATE_LIMITED carries retryAfterSeconds and a Retry-After header', async () => {
    mockState.session.send.mockRejectedValue(new ProviderError('rate_limited', 'slow down', 42));
    const res = await send();
    expectEnvelope(res, 429, 'GMAIL_RATE_LIMITED');
    expect(res.body.error.retryAfterSeconds).toBe(42);
    expect(res.headers['retry-after']).toBe('42');
  });

  it('stores nothing when Gmail rejects the message', async () => {
    const before = await rowIds(userId);
    mockState.session.send.mockRejectedValue(new ProviderError('rejected', 'no'));
    await send();
    expect(await rowIds(userId)).toEqual(before);
  });

  it('405 METHOD_NOT_ALLOWED with an Allow header for GET', async () => {
    const res = await (await entries.send()).get('/api/v1/messages/send').set('Authorization', bearer());
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('POST');
  });
});

// ---------------------------------------------------------------------------
// 4.4 POST /api/v1/messages/:id/read
// ---------------------------------------------------------------------------
describe('POST /api/v1/messages/:id/read (4.4)', () => {
  const read = async (id: string) =>
    (await entries.read()).post(`/api/v1/messages/${id}/read`).set('Authorization', bearer());
  const readId = `${TEST_PREFIX}read-1`;

  it('200 marks read and updates the stored copy', async () => {
    await live.messages.upsertMany(userId, [msg('read-1', 40, { labelIds: ['INBOX', 'UNREAD'], isRead: false })]);
    mockState.session.setRead.mockResolvedValue(msg('read-1', 40, { labelIds: ['INBOX'], isRead: true }));

    const res = await read(readId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: readId, isRead: true, labelIds: ['INBOX'] });
    expect(mockState.session.setRead).toHaveBeenCalledWith(readId, true);
    const { data } = await live.client.from('messages').select('is_read, label_ids').eq('user_id', userId).eq('id', readId).single();
    expect(data).toEqual({ is_read: true, label_ids: ['INBOX'] });
  });

  it('is idempotent: marking an already-read message succeeds again', async () => {
    mockState.session.setRead.mockResolvedValue(msg('read-1', 40, { isRead: true }));
    expect((await read(readId)).status).toBe(200);
    expect((await read(readId)).status).toBe(200);
  });

  it('works when the message is not in the stored copy yet', async () => {
    const id = `${TEST_PREFIX}never-stored`;
    expect(await rowIds(userId)).not.toContain(id);
    mockState.session.setRead.mockResolvedValue(msg('never-stored', 41, { isRead: true }));

    expect((await read(id)).status).toBe(200);
    expect(await rowIds(userId)).toContain(id);
  });

  it.each([
    ['MESSAGE_NOT_FOUND', 404, new ProviderError('not_found', 'no such message')],
    ['GMAIL_REAUTH_REQUIRED', 401, new ProviderError('reauth_required', 'login again')],
    ['GMAIL_UPSTREAM_ERROR', 502, new ProviderError('upstream', 'gmail 500')],
    ['INTERNAL_ERROR', 500, new Error('unexpected')],
  ])('%s (%i)', async (code, status, error) => {
    mockState.session.setRead.mockRejectedValue(error);
    expectEnvelope(await read(`${TEST_PREFIX}x`), status, code);
  });

  it('429 GMAIL_RATE_LIMITED carries retryAfterSeconds and a Retry-After header', async () => {
    mockState.session.setRead.mockRejectedValue(new ProviderError('rate_limited', 'slow down', 7));
    const res = await read(`${TEST_PREFIX}x`);
    expectEnvelope(res, 429, 'GMAIL_RATE_LIMITED');
    expect(res.body.error.retryAfterSeconds).toBe(7);
    expect(res.headers['retry-after']).toBe('7');
  });

  it('405 METHOD_NOT_ALLOWED with an Allow header for GET', async () => {
    const res = await (await entries.read()).get('/api/v1/messages/abc/read').set('Authorization', bearer());
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('POST');
  });
});

// ---------------------------------------------------------------------------
// 4.6 GET /api/cron/renew-watch
// ---------------------------------------------------------------------------
describe('GET /api/cron/renew-watch (4.6)', () => {
  const cron = async (auth?: string) => {
    const req = (await entries.cron()).get('/api/cron/renew-watch');
    return auth ? req.set('Authorization', auth) : req;
  };

  it.each([
    ['a missing header', undefined],
    ['a wrong secret', 'Bearer wrong'],
    ['the wrong scheme', `Basic ${CRON_SECRET}`],
    ['a user JWT instead of the cron secret', undefined],
  ])('401 UNAUTHENTICATED for %s', async (label, auth) => {
    const header = label.startsWith('a user JWT') ? bearer() : auth;
    expectEnvelope(await cron(header), 401, 'UNAUTHENTICATED');
  });

  it('200 renews every user, stores the new expiry, skips dead tokens, and never touches gmail_history_id', async () => {
    const [ok, dead, broken] = [await live.createUser(), await live.createUser(), await live.createUser()];
    await live.users.setHistoryId(ok.id, '321');
    mockState.cronUsers = [ok.id, dead.id, broken.id];
    const expiry = new Date(1_900_000_000_000);
    mockState.session.startNotifications.mockResolvedValueOnce({ expiresAt: expiry, syncCursor: '999999' });
    mockState.session.startNotifications.mockRejectedValueOnce(new ProviderError('reauth_required', 'dead'));
    mockState.session.startNotifications.mockRejectedValueOnce(new Error('network'));

    const res = await cron(`Bearer ${CRON_SECRET}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ renewed: 1, failed: 2 });
    const okRow = await live.users.getById(ok.id);
    expect(new Date(okRow!.gmail_watch_expiration!).getTime()).toBe(expiry.getTime());
    expect(okRow!.gmail_history_id).toBe('321');
    expect((await live.users.getById(dead.id))!.needs_reauth).toBe(true);
    expect((await live.users.getById(broken.id))!.needs_reauth).toBe(false);
    mockState.cronUsers = [];
  });

  it('200 with zero counts when there is nobody to renew', async () => {
    mockState.cronUsers = [];
    const res = await cron(`Bearer ${CRON_SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ renewed: 0, failed: 0 });
  });

  it('405 METHOD_NOT_ALLOWED with an Allow header for POST', async () => {
    const res = await (await entries.cron()).post('/api/cron/renew-watch').set('Authorization', `Bearer ${CRON_SECRET}`);
    expectEnvelope(res, 405, 'METHOD_NOT_ALLOWED');
    expect(res.headers.allow).toBe('GET');
  });
});
