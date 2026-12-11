import { randomBytes } from 'node:crypto';
import { google, type Auth } from 'googleapis';
import type { UserRepository, UpsertUserInput, WatchFields } from '../../src/db/users';
import { GmailAuth, type GmailAuthConfig } from '../../src/providers/gmail/auth';
import { decryptToken, encryptToken } from '../../src/providers/gmail/crypto';
import { ProviderError } from '../../src/types/provider';
import type { EncryptedTokenFields, UserRow } from '../../src/types/user';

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

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 'user-1',
    google_id: 'g-1',
    email: 'a@example.com',
    access_token_encrypted: null,
    refresh_token_encrypted: null,
    token_expires_at: null,
    gmail_history_id: null,
    gmail_watch_expiration: null,
    needs_reauth: false,
    created_at: '',
    updated_at: '',
    ...overrides,
  };
}

type FakeRepo = UserRepository & {
  upserts: UpsertUserInput[];
  tokenUpdates: EncryptedTokenFields[];
  watches: WatchFields[];
  reauthFlags: boolean[];
  stored: UserRow | null;
};

function makeRepo(stored: UserRow | null = null): FakeRepo {
  const repo: FakeRepo = {
    upserts: [],
    tokenUpdates: [],
    watches: [],
    reauthFlags: [],
    stored,
    async upsertByGoogleId(input) {
      repo.upserts.push(input);
      return makeUser();
    },
    async updateUserTokens(_id, tokens) {
      repo.tokenUpdates.push(tokens);
    },
    async getById() {
      return repo.stored;
    },
    async getByEmail() {
      return repo.stored;
    },
    async listActiveUserIds() {
      return [];
    },
    async setHistoryId() {},
    async setWatch(_id, watch) {
      repo.watches.push(watch);
    },
    async setNeedsReauth(_id, flag) {
      repo.reauthFlags.push(flag);
    },
  };
  return repo;
}

function mockWatch(response: { expiration: string; historyId: string }) {
  const watch = jest.fn().mockResolvedValue({ data: response });
  (google.gmail as unknown as jest.Mock).mockReturnValue({ users: { watch } });
  return watch;
}

describe('GmailAuth', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds a consent URL with offline access, consent prompt, scopes and state', () => {
    const auth = new GmailAuth({ config, users: makeRepo() });
    const url = new URL(auth.getAuthUrl('state-123'));
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('scope')).toContain('gmail.modify');
  });

  describe('handleCallback', () => {
    function stubExchange(client: Auth.OAuth2Client, tokens: Auth.Credentials) {
      jest.spyOn(client, 'getToken').mockResolvedValue({ tokens, res: null } as never);
      jest.spyOn(client, 'verifyIdToken').mockResolvedValue({
        getPayload: () => ({ sub: 'g-1', email: 'a@example.com' }),
      } as never);
    }

    it('encrypts both tokens, upserts on google_id, then registers the watch', async () => {
      const repo = makeRepo();
      const client = new google.auth.OAuth2();
      stubExchange(client, {
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expiry_date: 1_800_000_000_000,
        id_token: 'id-token',
      });
      const watch = mockWatch({ expiration: '1800000000000', historyId: '555' });
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });

      await auth.handleCallback('code');

      const upsert = repo.upserts[0]!;
      expect(upsert.googleId).toBe('g-1');
      expect(upsert.email).toBe('a@example.com');
      expect(upsert.tokens.access_token_encrypted).not.toContain('access-1');
      expect(upsert.tokens.refresh_token_encrypted).not.toContain('refresh-1');
      expect(decryptToken(upsert.tokens.access_token_encrypted!, key)).toBe('access-1');
      expect(decryptToken(upsert.tokens.refresh_token_encrypted!, key)).toBe('refresh-1');
      expect(watch).toHaveBeenCalledWith({
        userId: 'me',
        requestBody: { topicName: 'projects/p/topics/t', labelIds: ['INBOX'] },
      });
      expect(repo.watches[0]).toEqual({ expiration: new Date(1_800_000_000_000), historyId: '555' });
    });

    it('does not overwrite the stored refresh token when Google sends none', async () => {
      const repo = makeRepo();
      const client = new google.auth.OAuth2();
      stubExchange(client, { access_token: 'access-2', id_token: 'id-token' });
      mockWatch({ expiration: '1800000000000', historyId: '1' });
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });

      await auth.handleCallback('code');

      expect('refresh_token_encrypted' in repo.upserts[0]!.tokens).toBe(false);
    });

    it('reports a failed exchange as token_exchange_failed and stores nothing', async () => {
      const repo = makeRepo();
      const client = new google.auth.OAuth2();
      jest.spyOn(client, 'getToken').mockImplementation((async () => {
        throw new Error('invalid_grant: code=secret');
      }) as never);
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });

      const err = await auth.handleCallback('bad').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).kind).toBe('token_exchange_failed');
      expect((err as ProviderError).message).not.toContain('secret');
      expect(repo.upserts).toHaveLength(0);
    });
  });

  describe('token persistence listener', () => {
    it('encrypts and writes an auto-refreshed access token immediately', async () => {
      const repo = makeRepo();
      const client = new google.auth.OAuth2();
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });
      const handle = auth.attachTokenListener(client, 'user-1');

      client.emit('tokens', { access_token: 'new-access', expiry_date: 1_900_000_000_000 });
      await handle.flush();

      const update = repo.tokenUpdates[0]!;
      expect(decryptToken(update.access_token_encrypted!, key)).toBe('new-access');
      expect('refresh_token_encrypted' in update).toBe(false);
      expect(update.token_expires_at).toBe(new Date(1_900_000_000_000).toISOString());
    });

    it('reports a failed write through onPersistError without throwing', async () => {
      const repo = makeRepo();
      repo.updateUserTokens = async () => {
        throw new Error('db down');
      };
      const errors: Error[] = [];
      const client = new google.auth.OAuth2();
      const auth = new GmailAuth({
        config,
        users: repo,
        createClient: () => client,
        onPersistError: (e) => errors.push(e),
      });
      const handle = auth.attachTokenListener(client, 'user-1');

      client.emit('tokens', { access_token: 'x' });
      await handle.flush();

      expect(errors.map((e) => e.message)).toEqual(['db down']);
    });
  });

  describe('refreshStoredToken', () => {
    it('decrypts the stored refresh token, refreshes, and persists the new access token', async () => {
      const repo = makeRepo(
        makeUser({ refresh_token_encrypted: encryptToken('stored-refresh', key) }),
      );
      const client = new google.auth.OAuth2();
      let seenRefresh: string | null | undefined;
      jest.spyOn(client, 'getAccessToken').mockImplementation((async () => {
        seenRefresh = client.credentials.refresh_token;
        client.credentials = { ...client.credentials, access_token: 'fresh', expiry_date: 1_900_000_000_000 };
        client.emit('tokens', { access_token: 'fresh', expiry_date: 1_900_000_000_000 });
        return { token: 'fresh' };
      }) as never);
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });

      const tokens = await auth.refreshStoredToken('user-1');

      expect(seenRefresh).toBe('stored-refresh');
      expect(tokens.accessToken).toBe('fresh');
      expect(decryptToken(repo.tokenUpdates[0]!.access_token_encrypted!, key)).toBe('fresh');
    });

    it('requires re-login when no refresh token is stored', async () => {
      const auth = new GmailAuth({ config, users: makeRepo(makeUser()) });
      await expect(auth.refreshStoredToken('user-1')).rejects.toMatchObject({ kind: 'reauth_required' });
    });

    it('flags the user and reports reauth_required on invalid_grant', async () => {
      const repo = makeRepo(makeUser({ refresh_token_encrypted: encryptToken('dead', key) }));
      const client = new google.auth.OAuth2();
      jest.spyOn(client, 'getAccessToken').mockImplementation((async () => {
        throw Object.assign(new Error('invalid_grant'), { response: { data: { error: 'invalid_grant' } } });
      }) as never);
      const auth = new GmailAuth({ config, users: repo, createClient: () => client });

      await expect(auth.refreshStoredToken('user-1')).rejects.toMatchObject({ kind: 'reauth_required' });
      expect(repo.reauthFlags).toEqual([true]);
    });
  });
});
