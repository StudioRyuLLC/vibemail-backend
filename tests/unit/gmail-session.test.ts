import { google, type gmail_v1 } from 'googleapis';
import { GmailSession } from '../../src/providers/gmail/session';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const full = (id: string): gmail_v1.Schema$Message => ({
  id, threadId: 't', historyId: '5', internalDate: '1767225600000', labelIds: ['INBOX'],
  payload: { mimeType: 'text/plain', headers: [], body: { data: b64('x') } },
});

function makeSession(overrides: { list?: jest.Mock; get?: jest.Mock; profile?: jest.Mock } = {}) {
  const list = overrides.list ?? jest.fn();
  const get = overrides.get ?? jest.fn();
  const profile = overrides.profile ?? jest.fn();
  const gmail = { users: { getProfile: profile, messages: { list, get } } } as unknown as gmail_v1.Gmail;
  const client = new google.auth.OAuth2();
  return { session: new GmailSession(client, { gmail, now: () => new Date('2026-02-01T00:00:00.000Z') }), list, get, profile, client };
}

describe('GmailSession', () => {
  it('returns the account email and the history ID as the sync cursor', async () => {
    const { session } = makeSession({ profile: jest.fn().mockResolvedValue({ data: { emailAddress: 'a@x.com', historyId: '42' } }) });
    expect(await session.getProfile()).toEqual({ emailAddress: 'a@x.com', syncCursor: '42' });
  });

  it('lists a label, fetches each message in full and passes the page token through', async () => {
    const { session, list, get } = makeSession({
      list: jest.fn().mockResolvedValue({ data: { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'next' } }),
      get: jest.fn().mockImplementation(async ({ id }: { id: string }) => ({ data: full(id) })),
    });
    const page = await session.listMessages({ label: 'INBOX', limit: 2, cursor: 'tok' });

    expect(list).toHaveBeenCalledWith({ userId: 'me', labelIds: ['INBOX'], maxResults: 2, pageToken: 'tok' });
    expect(get).toHaveBeenCalledWith({ userId: 'me', id: 'a', format: 'full' });
    expect(page.messages.map((m) => m.id)).toEqual(['a', 'b']);
    expect(page.nextCursor).toBe('next');
  });

  it('handles an empty mailbox', async () => {
    const { session } = makeSession({ list: jest.fn().mockResolvedValue({ data: {} }) });
    expect(await session.listMessages({ label: 'INBOX', limit: 50 })).toEqual({ messages: [], nextCursor: null });
  });

  it('maps Gmail failures to provider errors', async () => {
    const { session } = makeSession({
      get: jest.fn().mockRejectedValue({ response: { status: 404 } }),
    });
    await expect(session.getMessage('gone')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('forwards token updates from the OAuth client', () => {
    const { session, client } = makeSession();
    const seen: unknown[] = [];
    session.onTokensUpdated((t) => seen.push(t));
    client.emit('tokens', { access_token: 'new', expiry_date: 1_900_000_000_000 });
    expect(seen).toEqual([{ accessToken: 'new', refreshToken: null, expiresAt: new Date(1_900_000_000_000) }]);
  });
});

describe('GmailSession delta sync and watch', () => {
  function withHistory(history: jest.Mock, get?: jest.Mock, watch?: jest.Mock) {
    const gmail = { users: { history: { list: history }, messages: { get: get ?? jest.fn() }, watch: watch ?? jest.fn() } } as unknown as gmail_v1.Gmail;
    return new GmailSession(new google.auth.OAuth2(), { gmail, pubsubTopic: 'projects/p/topics/t', now: () => new Date('2026-02-01T00:00:00.000Z') });
  }
  const getFull = jest.fn().mockImplementation(async ({ id }: { id: string }) => ({ data: full(id) }));

  it('collects added, label-changed and deleted messages across pages and returns the new cursor', async () => {
    const history = jest.fn()
      .mockResolvedValueOnce({ data: { history: [
        { messagesAdded: [{ message: { id: 'a' } }] },
        { labelsRemoved: [{ message: { id: 'b' } }] },
        { messagesAdded: [{ message: { id: 'gone' } }] },
      ], nextPageToken: 'p2', historyId: '200' } })
      .mockResolvedValueOnce({ data: { history: [{ messagesDeleted: [{ message: { id: 'gone' } }] }], historyId: '210' } });
    const session = withHistory(history, getFull);

    const changes = await session.getChanges('100');

    expect(history).toHaveBeenNthCalledWith(1, expect.objectContaining({ userId: 'me', startHistoryId: '100', historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'] }));
    expect(history).toHaveBeenNthCalledWith(2, expect.objectContaining({ pageToken: 'p2' }));
    expect(changes.upserted.map((m) => m.id)).toEqual(['a', 'b']);
    expect(changes.deletedIds).toEqual(['gone']);
    expect(changes.newCursor).toBe('210');
  });

  it('treats a message that vanished before it could be fetched as deleted', async () => {
    const history = jest.fn().mockResolvedValue({ data: { history: [{ messagesAdded: [{ message: { id: 'x' } }] }], historyId: '300' } });
    const get = jest.fn().mockRejectedValue({ response: { status: 404 } });
    const changes = await withHistory(history, get).getChanges('100');
    expect(changes).toEqual({ upserted: [], deletedIds: ['x'], newCursor: '300' });
  });

  it('keeps the old cursor when there is no news', async () => {
    const history = jest.fn().mockResolvedValue({ data: {} });
    expect(await withHistory(history).getChanges('100')).toEqual({ upserted: [], deletedIds: [], newCursor: '100' });
  });

  it('reports an expired history ID as cursor_expired', async () => {
    const history = jest.fn().mockRejectedValue({ response: { status: 404 } });
    await expect(withHistory(history).getChanges('1')).rejects.toMatchObject({ kind: 'cursor_expired' });
  });

  it('registers the watch on the topic for the inbox and returns the expiry', async () => {
    const watch = jest.fn().mockResolvedValue({ data: { expiration: '1800000000000', historyId: '77' } });
    const result = await withHistory(jest.fn(), undefined, watch).startNotifications();
    expect(watch).toHaveBeenCalledWith({ userId: 'me', requestBody: { topicName: 'projects/p/topics/t', labelIds: ['INBOX'] } });
    expect(result).toEqual({ expiresAt: new Date(1_800_000_000_000), syncCursor: '77' });
  });
});

describe('GmailSession send and read state', () => {
  function withMessages(messages: Record<string, jest.Mock>) {
    const gmail = { users: { messages } } as unknown as gmail_v1.Gmail;
    return new GmailSession(new google.auth.OAuth2(), { gmail, now: () => new Date('2026-02-01T00:00:00.000Z') });
  }
  const get = () => jest.fn().mockImplementation(async ({ id }: { id: string }) => ({ data: full(id) }));
  const input = { to: ['b@x.com'], subject: 's', body: 'b', bodyFormat: 'text' as const };

  it('sends raw with the thread id, then returns the full stored message', async () => {
    const send = jest.fn().mockResolvedValue({ data: { id: 'sent1' } });
    const message = await withMessages({ send, get: get() }).send({ ...input, threadId: 't9' });
    expect(send).toHaveBeenCalledWith({ userId: 'me', requestBody: { raw: expect.stringMatching(/^[A-Za-z0-9_-]+$/), threadId: 't9' } });
    expect(message.id).toBe('sent1');
  });

  it('omits threadId when there is none', async () => {
    const send = jest.fn().mockResolvedValue({ data: { id: 'sent1' } });
    await withMessages({ send, get: get() }).send(input);
    expect(send.mock.calls[0][0].requestBody).not.toHaveProperty('threadId');
  });

  it.each([[400], [404]])('reports a Gmail %i on send as rejected', async (status) => {
    const send = jest.fn().mockRejectedValue({ response: { status } });
    await expect(withMessages({ send, get: get() }).send(input)).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('reports expired Google access on send as reauth_required, and rate limits with a retry time', async () => {
    const dead = jest.fn().mockRejectedValue({ response: { status: 401 } });
    await expect(withMessages({ send: dead }).send(input)).rejects.toMatchObject({ kind: 'reauth_required' });
    const limited = jest.fn().mockRejectedValue({ response: { status: 429, headers: { 'retry-after': '30' } } });
    await expect(withMessages({ send: limited }).send(input)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSeconds: 30 });
  });

  it('removes UNREAD to mark read, adds it to mark unread, and returns the refreshed message', async () => {
    const modify = jest.fn().mockResolvedValue({ data: {} });
    const session = withMessages({ modify, get: get() });
    expect((await session.setRead('m1', true)).id).toBe('m1');
    expect(modify).toHaveBeenLastCalledWith({ userId: 'me', id: 'm1', requestBody: { removeLabelIds: ['UNREAD'] } });
    await session.setRead('m1', false);
    expect(modify).toHaveBeenLastCalledWith({ userId: 'me', id: 'm1', requestBody: { addLabelIds: ['UNREAD'] } });
  });

  it('reports an unknown message on mark read as not_found', async () => {
    const modify = jest.fn().mockRejectedValue({ response: { status: 404 } });
    await expect(withMessages({ modify }).setRead('nope', true)).rejects.toMatchObject({ kind: 'not_found' });
  });
});
