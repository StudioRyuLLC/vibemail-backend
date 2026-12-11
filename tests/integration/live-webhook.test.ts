import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import request from 'supertest';
import { ProviderError } from '../../src/types/provider';
import { createGmailWebhook } from '../../src/webhook/gmail-webhook';
import { asSession, mockSession, type MockSession } from '../helpers/live-session';
import { connectLive, TEST_PREFIX, type Live } from '../helpers/live-supabase';
import { makeMessage } from '../helpers/messages';

const TOKEN = 'webhook-shared-secret-for-tests';
const errors: Error[] = [];
const mockState: { live?: Live; session: MockSession } = { session: mockSession() };

// Only the Gmail session is mocked. Users and messages are the real Supabase repositories.
jest.mock('../../src/providers/gmail/wire', () => ({
  getWebhook: () =>
    createGmailWebhook({
      verificationToken: TOKEN,
      users: mockState.live!.users,
      messages: mockState.live!.messages,
      sessionFor: async () => asSession(mockState.session),
      onError: (e) => errors.push(e),
    }),
}));

type Entry = { default: (req: IncomingMessage, res: ServerResponse) => Promise<void> };
const agent = async () => request(createServer(((await import('../../api/webhook/gmail')) as Entry).default));

const push = (emailAddress: string, historyId = '999') => ({
  message: {
    data: Buffer.from(JSON.stringify({ emailAddress, historyId })).toString('base64url'),
    messageId: '1',
    publishTime: '2026-01-01T00:00:00Z',
  },
  subscription: 'projects/p/subscriptions/s',
});

const post = async (
  body: unknown,
  ...tokens: [token?: string]
) => {
  const token = tokens.length === 0 ? TOKEN : tokens[0];

  return (await agent())
    .post(`/webhook/gmail${token === undefined ? '' : `?token=${token}`}`)
    .send(body as object);
};

let live: Live;
beforeAll(async () => {
  live = await connectLive();
  mockState.live = live;
});
afterAll(async () => {
  await live?.cleanup();
});
beforeEach(() => {
  errors.length = 0;
  mockState.session = mockSession();
});

const stored = async (userId: string) => {
  const { data, error } = await live.client
    .from('messages')
    .select('id, is_read, label_ids, subject')
    .eq('user_id', userId)
    .order('id');
  if (error) throw new Error(error.message);
  return data ?? [];
};
const historyOf = async (userId: string) => (await live.users.getById(userId))?.gmail_history_id;

async function userWithHistory(historyId: string | null) {
  const user = await live.createUser();
  if (historyId) await live.users.setHistoryId(user.id, historyId);
  return user;
}

const at = (n: number) => new Date(1_750_000_000_000 + n * 60_000).toISOString();
const msg = (id: string, n: number, extra: Partial<ReturnType<typeof makeMessage>> = {}) => ({
  ...makeMessage(`${TEST_PREFIX}${id}`, at(n)),
  ...extra,
});

describe('POST /webhook/gmail: verification (401 UNAUTHENTICATED)', () => {
  it.each([
    ['a missing token', undefined],
    ['a wrong token', 'wrong'],
    ['an empty token', ''],
    ['a token with the right prefix', `${TOKEN}x`],
  ])('rejects %s with the error envelope and does no work', async (_label, token) => {
    const user = await userWithHistory('100');
    const res = await post(push(user.email), token);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: 'UNAUTHENTICATED', message: expect.any(String) } });
    expect(mockState.session.getChanges).not.toHaveBeenCalled();
    expect(await historyOf(user.id)).toBe('100');
  });
});

describe('POST /webhook/gmail: 204 once the delta is applied', () => {
  it('fetches the delta from the STORED history id (not the notification one) and updates the live copy', async () => {
    const user = await userWithHistory('100');
    await live.messages.upsertMany(user.id, [
      msg('unread', 1, { isRead: false, labelIds: ['INBOX', 'UNREAD'] }),
      msg('gone', 2),
      msg('stays', 3),
    ]);
    mockState.session.getChanges.mockResolvedValue({
      upserted: [msg('unread', 1, { isRead: true, labelIds: ['INBOX'] }), msg('fresh', 4, { subject: 'new mail' })],
      deletedIds: [`${TEST_PREFIX}gone`],
      newCursor: '150',
    });

    const res = await post(push(user.email, '777'));

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(mockState.session.getChanges).toHaveBeenCalledWith('100');
    const rows = await stored(user.id);
    expect(rows.map((r) => r.id)).toEqual([`${TEST_PREFIX}fresh`, `${TEST_PREFIX}stays`, `${TEST_PREFIX}unread`]);
    expect(rows.find((r) => r.id === `${TEST_PREFIX}unread`)).toMatchObject({ is_read: true, label_ids: ['INBOX'] });
    expect(await historyOf(user.id)).toBe('150');
  });

  it('is idempotent: delivering the same notification twice leaves the same state', async () => {
    const user = await userWithHistory('100');
    mockState.session.getChanges.mockResolvedValue({ upserted: [msg('a', 1)], deletedIds: [], newCursor: '120' });

    expect((await post(push(user.email))).status).toBe(204);
    expect((await post(push(user.email))).status).toBe(204);

    expect(await stored(user.id)).toHaveLength(1);
    expect(await historyOf(user.id)).toBe('120');
  });

  it('acknowledges an empty delta and still advances the stored cursor', async () => {
    const user = await userWithHistory('100');
    mockState.session.getChanges.mockResolvedValue({ upserted: [], deletedIds: [], newCursor: '101' });

    expect((await post(push(user.email))).status).toBe(204);
    expect(await historyOf(user.id)).toBe('101');
  });

  it('does not touch another user\'s messages', async () => {
    const [a, b] = [await userWithHistory('1'), await userWithHistory('1')];
    await live.messages.upsertMany(b.id, [msg('same-id', 1)]);
    mockState.session.getChanges.mockResolvedValue({ upserted: [], deletedIds: [`${TEST_PREFIX}same-id`], newCursor: '2' });

    await post(push(a.email));

    expect(await stored(b.id)).toHaveLength(1);
  });
});

describe('POST /webhook/gmail: acknowledged with 204 because a retry cannot help', () => {
  it('an unknown user', async () => {
    const res = await post(push(`${TEST_PREFIX}nobody@example.invalid`));
    expect(res.status).toBe(204);
    expect(mockState.session.getChanges).not.toHaveBeenCalled();
  });

  it.each([
    ['data that is not base64 JSON', { message: { data: 'bm90IGpzb24' } }],
    ['JSON without historyId', { message: { data: Buffer.from('{"emailAddress":"a@b.c"}').toString('base64url') } }],
    ['a body with no message', { subscription: 's' }],
    ['an empty body', {}],
  ])('an undecodable notification (%s)', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(204);
    expect(mockState.session.getChanges).not.toHaveBeenCalled();
  });

  it('a user whose refresh token is dead (reauth_required)', async () => {
    const user = await userWithHistory('100');
    mockState.session.getChanges.mockRejectedValue(new ProviderError('reauth_required', 'login again'));

    expect((await post(push(user.email))).status).toBe(204);
    expect(await historyOf(user.id)).toBe('100');
  });
});

describe('POST /webhook/gmail: recovery re-runs the initial sync', () => {
  const profile = { emailAddress: 'x@example.invalid', syncCursor: '5000' };

  it('when Gmail says the stored history id is too old (cursor_expired)', async () => {
    const user = await userWithHistory('1');
    await live.messages.upsertMany(user.id, [msg('stale', 1)]);
    mockState.session.getChanges.mockRejectedValue(new ProviderError('cursor_expired', 'too old'));
    mockState.session.getProfile.mockResolvedValue(profile);
    mockState.session.listMessages.mockResolvedValue({ messages: [msg('r1', 5), msg('r2', 6)], nextCursor: null });

    expect((await post(push(user.email))).status).toBe(204);

    expect(mockState.session.getChanges).toHaveBeenCalledWith('1');
    expect(mockState.session.listMessages).toHaveBeenCalledWith({ label: 'INBOX', limit: 50 });
    expect(await historyOf(user.id)).toBe('5000');
    expect((await stored(user.id)).map((r) => r.id)).toEqual(
      expect.arrayContaining([`${TEST_PREFIX}r1`, `${TEST_PREFIX}r2`]),
    );
  });

  it('when the user has no stored history id (the initial sync failed earlier)', async () => {
    const user = await userWithHistory(null);
    mockState.session.getProfile.mockResolvedValue(profile);
    mockState.session.listMessages.mockResolvedValue({ messages: [msg('first', 1)], nextCursor: null });

    expect((await post(push(user.email))).status).toBe(204);

    expect(mockState.session.getChanges).not.toHaveBeenCalled();
    expect(await historyOf(user.id)).toBe('5000');
    expect(await stored(user.id)).toHaveLength(1);
  });
});

describe('POST /webhook/gmail: 500 INTERNAL_ERROR so Pub/Sub retries', () => {
  it('returns the envelope and leaves the cursor unchanged when Gmail fails', async () => {
    const user = await userWithHistory('100');
    mockState.session.getChanges.mockRejectedValue(new ProviderError('upstream', 'boom'));

    const res = await post(push(user.email));

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: expect.any(String) } });
    expect(await historyOf(user.id)).toBe('100');
  });

  it('never puts the verification token in an error report', async () => {
    const user = await userWithHistory('100');
    mockState.session.getChanges.mockRejectedValue(new Error('processing failed'));

    await post(push(user.email));

    expect(errors.length).toBeGreaterThan(0);
    for (const e of errors) expect(`${e.message}${e.stack ?? ''}`).not.toContain(TOKEN);
  });
});

describe('POST /webhook/gmail: wrong method (405 METHOD_NOT_ALLOWED)', () => {
  it('rejects GET with an Allow header and the envelope', async () => {
    const res = await (await agent()).get(`/webhook/gmail?token=${TOKEN}`);
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
    expect(res.body).toEqual({ error: { code: 'METHOD_NOT_ALLOWED', message: expect.any(String) } });
  });
});
