import { randomBytes, randomUUID } from 'node:crypto';
import { google, type Auth } from 'googleapis';
import { GmailAuth, type GmailAuthConfig } from '../../src/providers/gmail/auth';
import { decryptToken, encryptToken } from '../../src/providers/gmail/crypto';
import { createOAuthHandlers, STATE_COOKIE } from '../../src/providers/gmail/oauth-handlers';
import { verifyJwt } from '../../src/middleware/jwt';
import { runInitialSync } from '../../src/sync/initial-sync';
import type { UserRow } from '../../src/types/user';
import { makeMessage } from '../helpers/messages';
import { asSession, mockSession } from '../helpers/live-session';
import { connectLive, TEST_PREFIX, type Live } from '../helpers/live-supabase';

// Google is mocked; Supabase is real.
jest.mock('googleapis', () => {
  const actual = jest.requireActual<typeof import('googleapis')>('googleapis');
  return { ...actual, google: { ...actual.google, gmail: jest.fn() } };
});

const key = randomBytes(32);
const config: GmailAuthConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUri: 'http://localhost:3000/api/v1/auth/google/callback',
  pubsubTopic: 'projects/p/topics/t',
  encryptionKey: key,
};
const FRONTEND = 'http://localhost:3001';
process.env.JWT_SECRET = 'live-oauth-secret-that-is-at-least-32-chars';

let live: Live;
beforeAll(async () => {
  live = await connectLive();
});
afterAll(async () => {
  await live?.cleanup();
});
afterEach(() => jest.restoreAllMocks());

const rowFor = async (id: string): Promise<UserRow> => {
  const { data, error } = await live.client.from('users').select('*').eq('id', id).single<UserRow>();
  if (error) throw new Error(error.message);
  return data;
};

function stubExchange(client: Auth.OAuth2Client, sub: string, tokens: Auth.Credentials) {
  jest.spyOn(client, 'getToken').mockResolvedValue({ tokens: { id_token: 'id', ...tokens }, res: null } as never);
  jest.spyOn(client, 'verifyIdToken').mockResolvedValue({
    getPayload: () => ({ sub, email: `${sub}@example.invalid` }),
  } as never);
}

function stubWatch(expiration: number, historyId: string) {
  const watch = jest.fn().mockResolvedValue({ data: { expiration: String(expiration), historyId } });
  (google.gmail as unknown as jest.Mock).mockReturnValue({ users: { watch } });
  return watch;
}

const newAuth = (client: Auth.OAuth2Client, onPersistError?: (e: Error) => void) =>
  new GmailAuth({ config, users: live.users, createClient: () => client, onPersistError });

describe('token encryption at rest (live users table)', () => {
  it('stores access and refresh tokens as AES-256-GCM payloads, never plain text', async () => {
    const sub = `${TEST_PREFIX}${randomUUID()}`;
    const client = new google.auth.OAuth2();
    stubExchange(client, sub, { access_token: 'plain-access-1', refresh_token: 'plain-refresh-1', expiry_date: 1_900_000_000_000 });
    stubWatch(1_900_000_000_000, '555');

    const user = await newAuth(client).handleCallback('code');
    const row = await rowFor(user.id);

    expect(row.access_token_encrypted).toMatch(/^v1\./);
    expect(row.refresh_token_encrypted).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain('plain-access-1');
    expect(JSON.stringify(row)).not.toContain('plain-refresh-1');
    expect(decryptToken(row.access_token_encrypted!, key)).toBe('plain-access-1');
    expect(decryptToken(row.refresh_token_encrypted!, key)).toBe('plain-refresh-1');
    expect(new Date(row.token_expires_at!).getTime()).toBe(1_900_000_000_000);
  });

  it('cannot be decrypted with a different key', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('secret', key) });
    const row = await rowFor(user.id);
    expect(() => decryptToken(row.refresh_token_encrypted!, randomBytes(32))).toThrow();
  });
});

describe('persistence on callback (upsert on google_id)', () => {
  it('registers the watch and stores its expiry and the initial history id', async () => {
    const client = new google.auth.OAuth2();
    stubExchange(client, `${TEST_PREFIX}${randomUUID()}`, { access_token: 'a', refresh_token: 'r' });
    const watch = stubWatch(1_900_000_000_000, '777');

    const user = await newAuth(client).handleCallback('code');
    const row = await rowFor(user.id);

    expect(watch).toHaveBeenCalledWith({ userId: 'me', requestBody: { topicName: 'projects/p/topics/t', labelIds: ['INBOX'] } });
    expect(new Date(row.gmail_watch_expiration!).getTime()).toBe(1_900_000_000_000);
    expect(row.gmail_history_id).toBe('777');
  });

  it('updates the same row when the same google_id logs in again, and keeps the stored refresh token if Google sends none', async () => {
    const sub = `${TEST_PREFIX}${randomUUID()}`;
    const first = new google.auth.OAuth2();
    stubExchange(first, sub, { access_token: 'a1', refresh_token: 'keep-me' });
    stubWatch(1_900_000_000_000, '1');
    const user = await newAuth(first).handleCallback('code-1');

    const second = new google.auth.OAuth2();
    stubExchange(second, sub, { access_token: 'a2' });
    const again = await newAuth(second).handleCallback('code-2');

    expect(again.id).toBe(user.id);
    const { count } = await live.client.from('users').select('id', { count: 'exact', head: true }).eq('google_id', sub);
    expect(count).toBe(1);
    const row = await rowFor(user.id);
    expect(decryptToken(row.refresh_token_encrypted!, key)).toBe('keep-me');
    expect(decryptToken(row.access_token_encrypted!, key)).toBe('a2');
  });

  it('clears needs_reauth at login', async () => {
    const sub = `${TEST_PREFIX}${randomUUID()}`;
    const first = new google.auth.OAuth2();
    stubExchange(first, sub, { access_token: 'a', refresh_token: 'r' });
    stubWatch(1_900_000_000_000, '1');
    const user = await newAuth(first).handleCallback('c1');
    await live.users.setNeedsReauth(user.id, true);

    const second = new google.auth.OAuth2();
    stubExchange(second, sub, { access_token: 'b' });
    await newAuth(second).handleCallback('c2');

    expect((await rowFor(user.id)).needs_reauth).toBe(false);
  });

  it('stores nothing when the code exchange fails', async () => {
    const client = new google.auth.OAuth2();
    jest.spyOn(client, 'getToken').mockImplementation((async () => {
      throw new Error('invalid_grant');
    }) as never);
    const before = await live.client.from('users').select('id', { count: 'exact', head: true });

    await expect(newAuth(client).handleCallback('bad')).rejects.toMatchObject({ kind: 'token_exchange_failed' });
    const after = await live.client.from('users').select('id', { count: 'exact', head: true });
    expect(after.count).toBe(before.count);
  });
});

describe('token persistence listener (live users table)', () => {
  it('writes an auto-refreshed access token, encrypted, as soon as the client emits it', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('refresh', key) });
    const client = new google.auth.OAuth2();
    const auth = newAuth(client);
    const handle = auth.attachTokenListener(client, user.id);

    client.emit('tokens', { access_token: 'auto-refreshed', expiry_date: 1_950_000_000_000 });
    await handle.flush();

    const row = await rowFor(user.id);
    expect(decryptToken(row.access_token_encrypted!, key)).toBe('auto-refreshed');
    expect(JSON.stringify(row)).not.toContain('auto-refreshed');
    expect(new Date(row.token_expires_at!).getTime()).toBe(1_950_000_000_000);
    // The event carried no refresh token, so the stored one is untouched.
    expect(decryptToken(row.refresh_token_encrypted!, key)).toBe('refresh');
  });

  it('persists a new refresh token when Google issues one', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('old', key) });
    const client = new google.auth.OAuth2();
    const handle = newAuth(client).attachTokenListener(client, user.id);

    client.emit('tokens', { access_token: 'x', refresh_token: 'rotated' });
    await handle.flush();

    expect(decryptToken((await rowFor(user.id)).refresh_token_encrypted!, key)).toBe('rotated');
  });

  it('fires once per event and writes each one', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('r', key) });
    const client = new google.auth.OAuth2();
    const spy = jest.spyOn(live.users, 'updateUserTokens');
    const handle = newAuth(client).attachTokenListener(client, user.id);

    client.emit('tokens', { access_token: 'one' });
    client.emit('tokens', { access_token: 'two' });
    await handle.flush();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(decryptToken((await rowFor(user.id)).access_token_encrypted!, key)).toBe('two');
  });

  it('reports a failed write through onPersistError instead of throwing', async () => {
    const client = new google.auth.OAuth2();
    const errors: Error[] = [];
    jest.spyOn(live.users, 'updateUserTokens').mockRejectedValue(new Error('db write failed'));
    const handle = newAuth(client, (e) => errors.push(e)).attachTokenListener(client, randomUUID());

    client.emit('tokens', { access_token: 'x' });
    await handle.flush();

    expect(errors.map((e) => e.message)).toEqual(['db write failed']);
  });
});

describe('refreshing from the stored refresh token (live users table)', () => {
  it('decrypts the stored refresh token, refreshes and persists the new access token', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('stored-refresh', key) });
    const client = new google.auth.OAuth2();
    let seen: string | null | undefined;
    jest.spyOn(client, 'getAccessToken').mockImplementation((async () => {
      seen = client.credentials.refresh_token;
      client.credentials = { ...client.credentials, access_token: 'fresh', expiry_date: 1_960_000_000_000 };
      client.emit('tokens', { access_token: 'fresh', expiry_date: 1_960_000_000_000 });
      return { token: 'fresh' };
    }) as never);

    const tokens = await newAuth(client).refreshStoredToken(user.id);

    expect(seen).toBe('stored-refresh');
    expect(tokens.accessToken).toBe('fresh');
    expect(decryptToken((await rowFor(user.id)).access_token_encrypted!, key)).toBe('fresh');
  });

  it('flags needs_reauth in the database on invalid_grant', async () => {
    const user = await live.createUser({ refreshTokenEncrypted: encryptToken('dead', key) });
    const client = new google.auth.OAuth2();
    jest.spyOn(client, 'getAccessToken').mockImplementation((async () => {
      throw Object.assign(new Error('invalid_grant'), { response: { data: { error: 'invalid_grant' } } });
    }) as never);

    await expect(newAuth(client).refreshStoredToken(user.id)).rejects.toMatchObject({ kind: 'reauth_required' });
    expect((await rowFor(user.id)).needs_reauth).toBe(true);
  });

  it('requires re-login when no refresh token is stored', async () => {
    const user = await live.createUser();
    await expect(newAuth(new google.auth.OAuth2()).refreshStoredToken(user.id)).rejects.toMatchObject({
      kind: 'reauth_required',
    });
  });
});

describe('OAuth callback redirects (GET /api/v1/auth/google/callback, live users and messages)', () => {
  function handlers(client: Auth.OAuth2Client, sessionMessages = 50) {
    const session = mockSession();
    session.getProfile.mockResolvedValue({ emailAddress: 'x@example.invalid', syncCursor: '4242' });
    session.listMessages.mockResolvedValue({
      messages: Array.from({ length: sessionMessages }, (_, i) =>
        makeMessage(`${TEST_PREFIX}init-${i}`, new Date(1_700_000_000_000 + i * 1000).toISOString()),
      ),
      nextCursor: null,
    });
    return {
      session,
      oauth: createOAuthHandlers({
        auth: newAuth(client),
        frontendUrl: FRONTEND,
        secureCookie: false,
        generateState: () => 'state-1',
        initialSync: (userId) =>
          runInitialSync({ userId, session: asSession(session), users: live.users, messages: live.messages }),
      }),
    };
  }

  it('begin sets the state cookie and redirects to Google with the same state', async () => {
    const { oauth } = handlers(new google.auth.OAuth2(config.clientId, config.clientSecret, config.redirectUri));
    const res = await oauth.begin();
    expect(res.status).toBe(302);
    expect(new URL(String(res.headers.Location)).searchParams.get('state')).toBe('state-1');
    expect(String(res.headers['Set-Cookie'])).toMatch(/HttpOnly; SameSite=Lax; Path=\/api\/v1\/auth\/google; Max-Age=600/);
  });

  it('302 to /inbox#token=<jwt>: stores 50 messages, the history id, and issues a JWT whose sub is the user id', async () => {
    const client = new google.auth.OAuth2();
    stubExchange(client, `${TEST_PREFIX}${randomUUID()}`, { access_token: 'a', refresh_token: 'r' });
    stubWatch(1_900_000_000_000, '10');
    const { oauth } = handlers(client);

    const res = await oauth.callback({ query: { code: 'c', state: 'state-1' }, cookies: { [STATE_COOKIE]: 'state-1' } });

    expect(res.status).toBe(302);
    expect(res.headers['Cache-Control']).toBe('no-store');
    const location = String(res.headers.Location);
    expect(location.startsWith(`${FRONTEND}/inbox#token=`)).toBe(true);
    const userId = verifyJwt(location.split('#token=')[1]);
    expect(userId).toEqual(expect.any(String));

    const row = await rowFor(userId!);
    expect(row.gmail_history_id).toBe('4242'); // the initial sync records the profile cursor
    const { count } = await live.client.from('messages').select('id', { count: 'exact', head: true }).eq('user_id', userId!);
    expect(count).toBe(50);
    expect(location).not.toContain('access_token');
  });

  it.each([
    ['access_denied (Google error param)', { error: 'access_denied' }, {}, 'access_denied'],
    ['invalid_state (no cookie)', { code: 'c', state: 's' }, {}, 'invalid_state'],
    ['invalid_state (mismatch)', { code: 'c', state: 's' }, { [STATE_COOKIE]: 'other' }, 'invalid_state'],
    ['invalid_state (no state)', { code: 'c' }, { [STATE_COOKIE]: 's' }, 'invalid_state'],
  ])('302 to /login?error= for %s', async (_label, query, cookies, code) => {
    const { oauth } = handlers(new google.auth.OAuth2());
    const res = await oauth.callback({ query, cookies });
    expect(res.status).toBe(302);
    expect(res.headers.Location).toBe(`${FRONTEND}/login?error=${code}`);
    expect(res.headers['Cache-Control']).toBe('no-store');
  });

  it('302 to /login?error=token_exchange_failed when Google rejects the code, and stores no user', async () => {
    const client = new google.auth.OAuth2();
    jest.spyOn(client, 'getToken').mockImplementation((async () => {
      throw new Error('invalid_grant');
    }) as never);
    const { oauth } = handlers(client);
    const before = await live.client.from('users').select('id', { count: 'exact', head: true });

    const res = await oauth.callback({ query: { code: 'bad', state: 's' }, cookies: { [STATE_COOKIE]: 's' } });

    expect(res.headers.Location).toBe(`${FRONTEND}/login?error=token_exchange_failed`);
    const after = await live.client.from('users').select('id', { count: 'exact', head: true });
    expect(after.count).toBe(before.count);
  });

  it('still logs the user in when the initial sync fails', async () => {
    const client = new google.auth.OAuth2();
    stubExchange(client, `${TEST_PREFIX}${randomUUID()}`, { access_token: 'a', refresh_token: 'r' });
    stubWatch(1_900_000_000_000, '10');
    const { oauth, session } = handlers(client);
    session.getProfile.mockRejectedValue(new Error('gmail down'));

    const res = await oauth.callback({ query: { code: 'c', state: 's' }, cookies: { [STATE_COOKIE]: 's' } });

    expect(String(res.headers.Location)).toContain('/inbox#token=');
  });
});
