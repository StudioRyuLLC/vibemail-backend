import { createDbFromRepositories } from '../../src/db';
import { createGmailWebhook } from '../../src/webhook/gmail-webhook';
import { ProviderError, type MailProviderSession } from '../../src/types/provider';
import { fakeMessages, fakeUsers, makeUser } from '../helpers/fakes';
import { makeMessage } from '../helpers/messages';

const TOKEN = 'webhook-secret';
const push = (email: string, historyId: string) => ({
  message: { data: Buffer.from(JSON.stringify({ emailAddress: email, historyId })).toString('base64url'), messageId: '1' },
  subscription: 's',
});

function setup(opts: { user?: Partial<Parameters<typeof makeUser>[0]> | null; session?: Partial<MailProviderSession> } = {}) {
  const users = fakeUsers(opts.user === null ? [] : [makeUser(opts.user ?? {})]);
  const messages = fakeMessages();
  const errors: Error[] = [];
  const session = {
    getProfile: jest.fn().mockResolvedValue({ emailAddress: 'a@example.com', syncCursor: '900' }),
    listMessages: jest.fn().mockResolvedValue({ messages: [makeMessage('m9', '2026-01-01T00:00:00.000Z')], nextCursor: null }),
    getChanges: jest.fn().mockResolvedValue({ upserted: [makeMessage('m1', '2026-01-01T00:00:00.000Z')], deletedIds: ['m0'], newCursor: '150' }),
    ...opts.session,
  };
  const handle = createGmailWebhook({
    verificationToken: TOKEN,
    users: users.repo,
    db: createDbFromRepositories(users.repo, messages.repo),
    sessionFor: async () => session as unknown as MailProviderSession,
    onError: (e) => errors.push(e),
  });
  return { handle, users, messages, session, errors };
}

const call = (handle: ReturnType<typeof setup>['handle'], token: string | undefined, body: unknown) =>
  handle({ query: token === undefined ? {} : { token }, cookies: {}, body });

describe('POST /webhook/gmail', () => {
  it.each([[undefined], ['wrong'], ['']])('returns 401 with the error envelope for token %p, and does nothing', async (token) => {
    const t = setup();
    const result = await call(t.handle, token, push('a@example.com', '120'));
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Invalid webhook token.' } });
    expect(t.session.getChanges).not.toHaveBeenCalled();
  });

  it('fetches the delta from the stored history ID, applies it and stores the new cursor', async () => {
    const t = setup();
    const result = await call(t.handle, TOKEN, push('a@example.com', '120'));
    expect(result.status).toBe(204);
    expect(t.session.getChanges).toHaveBeenCalledWith('100');
    expect(t.messages.log.upserts[0]!.map((m) => m.id)).toEqual(['m1']);
    expect(t.messages.log.deletes).toEqual([['m0']]);
    expect(t.users.log.history).toEqual([['u1', '150']]);
  });

  it('acknowledges an unknown user without syncing', async () => {
    const t = setup({ user: null });
    expect((await call(t.handle, TOKEN, push('nobody@example.com', '1'))).status).toBe(204);
    expect(t.session.getChanges).not.toHaveBeenCalled();
  });

  it('re-runs the initial sync when the history ID is too old', async () => {
    const t = setup({ session: { getChanges: jest.fn().mockRejectedValue(new ProviderError('cursor_expired', 'old')) } });
    expect((await call(t.handle, TOKEN, push('a@example.com', '120'))).status).toBe(204);
    expect(t.session.listMessages).toHaveBeenCalledWith({ label: 'INBOX', limit: 50 });
    expect(t.users.log.history).toEqual([['u1', '900']]);
    expect(t.messages.log.upserts[0]!.map((m) => m.id)).toEqual(['m9']);
  });

  it('re-runs the initial sync when no history ID is stored', async () => {
    const t = setup({ user: { gmail_history_id: null } });
    expect((await call(t.handle, TOKEN, push('a@example.com', '120'))).status).toBe(204);
    expect(t.session.getChanges).not.toHaveBeenCalled();
    expect(t.session.listMessages).toHaveBeenCalled();
  });

  it('returns 500 with the envelope on a processing failure so Pub/Sub retries', async () => {
    const t = setup({ session: { getChanges: jest.fn().mockRejectedValue(new ProviderError('upstream', 'down')) } });
    const result = await call(t.handle, TOKEN, push('a@example.com', '120'));
    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(t.users.log.history).toEqual([]);
  });

  it('acknowledges a user who must log in again, since retrying cannot help', async () => {
    const t = setup({ session: { getChanges: jest.fn().mockRejectedValue(new ProviderError('reauth_required', 'x')) } });
    expect((await call(t.handle, TOKEN, push('a@example.com', '120'))).status).toBe(204);
  });

  it.each([[undefined], [{}], [{ message: { data: '!!!' } }], [{ message: { data: Buffer.from('{"x":1}').toString('base64url') } }]])(
    'acknowledges an undecodable notification %#',
    async (body) => {
      const t = setup();
      expect((await call(t.handle, TOKEN, body)).status).toBe(204);
      expect(t.session.getChanges).not.toHaveBeenCalled();
      expect(t.errors).toHaveLength(1);
    },
  );

  it('never puts the token in an error report', async () => {
    const t = setup({ session: { getChanges: jest.fn().mockRejectedValue(new Error('boom')) } });
    await call(t.handle, TOKEN, push('a@example.com', '120'));
    expect(JSON.stringify(t.errors.map((e) => e.message))).not.toContain(TOKEN);
  });
});
