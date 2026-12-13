import { randomBytes } from 'node:crypto';
import { google, type Auth } from 'googleapis';
import type { UserRepository } from '../../db/users';
import {
  INBOX,
  ProviderError,
  type MailProvider,
  type ProviderTokens,
} from '../../types/provider';
import { ConfigError } from '../../types/config-error';
import type { EncryptedTokenFields, UserRow } from '../../types/user';
import { decryptToken, encryptToken, parseEncryptionKey } from './crypto';
import { isInvalidGrant, mapGoogleError } from './errors';

type OAuth2Client = Auth.OAuth2Client;

export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'openid',
  'email',
] as const;

export type GmailAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  pubsubTopic: string;
  encryptionKey: Buffer;
};

export function loadGmailAuthConfig(env: NodeJS.ProcessEnv = process.env): GmailAuthConfig {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`${name} is not set`);
    return value;
  };
  return {
    clientId: need('GOOGLE_CLIENT_ID'),
    clientSecret: need('GOOGLE_CLIENT_SECRET'),
    redirectUri: need('GOOGLE_REDIRECT_URI'),
    pubsubTopic: need('GOOGLE_PUBSUB_TOPIC'),
    encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
  };
}

export type GmailAuthDeps = {
  config: GmailAuthConfig;
  users: UserRepository;
  /** Called when a token write from the listener fails. Must not log token values. */
  onPersistError?: (err: Error) => void;
  /** Called when registering the Gmail watch fails during the OAuth callback. */
  onWatchError?: (err: Error) => void;
  /** Test seam: defaults to a real googleapis OAuth2 client. */
  createClient?: () => OAuth2Client;
};

type TokenListenerHandle = { flush(): Promise<void> };

export class GmailAuth implements Pick<MailProvider, 'getAuthUrl' | 'exchangeCode' | 'refreshAccessToken'> {
  private readonly config: GmailAuthConfig;
  private readonly users: UserRepository;
  private readonly onPersistError: (err: Error) => void;
  private readonly onWatchError: (err: Error) => void;
  private readonly makeClient: () => OAuth2Client;

  constructor(deps: GmailAuthDeps) {
    this.config = deps.config;
    this.users = deps.users;
    this.onPersistError = deps.onPersistError ?? (() => undefined);
    this.onWatchError = deps.onWatchError ?? (() => undefined);
    this.makeClient =
      deps.createClient ??
      (() =>
        new google.auth.OAuth2(
          deps.config.clientId,
          deps.config.clientSecret,
          deps.config.redirectUri,
        ));
  }

  /** Builds the consent URL. `offline` + `consent` make Google issue a refresh token. */
  getAuthUrl(state: string): string {
    return this.makeClient().generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [...GMAIL_SCOPES],
      state,
    });
  }

  /** Starts a login: a fresh random state and the consent URL that carries it. */
  initiateOAuth(state: string = randomBytes(32).toString('base64url')): { url: string; state: string } {
    return { url: this.getAuthUrl(state), state };
  }

  /** Exchanges an authorization code for tokens. Does not persist anything. */
  async exchangeCode(code: string): Promise<ProviderTokens> {
    const { tokens } = await this.exchange(this.makeClient(), code);
    return toProviderTokens(tokens);
  }

  /** Uses a plain refresh token to obtain a new access token. Does not persist anything. */
  async refreshAccessToken(refreshToken: string): Promise<ProviderTokens> {
    const client = this.makeClient();
    client.setCredentials({ refresh_token: refreshToken });
    try {
      await client.getAccessToken();
    } catch (err) {
      throw mapGoogleError(err);
    }
    return toProviderTokens({ ...client.credentials, refresh_token: refreshToken });
  }

  /**
   * OAuth callback: exchange the code, upsert the user with encrypted tokens
   * (conflict on google_id), then register the Gmail watch.
   */
  async handleCallback(code: string): Promise<UserRow> {
    const client = this.makeClient();
    const { tokens, googleId, email } = await this.exchange(client, code);

    const user = await this.users.upsertByGoogleId({
      googleId,
      email,
      tokens: this.encryptFields(tokens),
    });

    client.setCredentials(tokens);
    this.attachTokenListener(client, user.id);
    // A watch failure must not block login: the daily renewal job re-registers it.
    try {
      await this.registerWatch(client, user.id, { storeHistoryId: true });
    } catch (err) {
      this.onWatchError(err instanceof Error ? err : new Error('watch registration failed'));
    }
    return user;
  }

  /**
   * Token refresh from storage: load the encrypted refresh token, decrypt it and
   * obtain a new access token. The 'tokens' listener writes the new token back
   * before this resolves. A dead refresh token flags the user for re-login.
   */
  async refreshStoredToken(userId: string): Promise<ProviderTokens> {
    const user = await this.users.getById(userId);
    if (!user?.refresh_token_encrypted) {
      throw new ProviderError('reauth_required', 'No stored refresh token');
    }
    const refreshToken = decryptToken(user.refresh_token_encrypted, this.config.encryptionKey);

    const client = this.makeClient();
    // Only the refresh token is set, so getAccessToken must fetch a new access token.
    client.setCredentials({ refresh_token: refreshToken });
    const listener = this.attachTokenListener(client, userId);
    try {
      await client.getAccessToken();
      await listener.flush();
    } catch (err) {
      await listener.flush().catch(() => undefined);
      if (isInvalidGrant(err)) {
        await this.users.setNeedsReauth(userId, true);
      }
      throw mapGoogleError(err);
    }
    return toProviderTokens({ ...client.credentials, refresh_token: refreshToken });
  }

  /**
   * An OAuth 2 client for a stored user: decrypts their tokens, sets them as
   * credentials (the library refreshes the access token when it expires) and
   * attaches the persistence listener. Throws reauth_required if no refresh token.
   */
  async clientForUser(userId: string): Promise<OAuth2Client> {
    const user = await this.users.getById(userId);
    if (!user?.refresh_token_encrypted || user.needs_reauth) {
      throw new ProviderError('reauth_required', 'The user must log in again');
    }
    const key = this.config.encryptionKey;
    const client = this.makeClient();
    client.setCredentials({
      refresh_token: decryptToken(user.refresh_token_encrypted, key),
      ...(user.access_token_encrypted
        ? { access_token: decryptToken(user.access_token_encrypted, key) }
        : {}),
      ...(user.token_expires_at ? { expiry_date: new Date(user.token_expires_at).getTime() } : {}),
    });
    this.attachTokenListener(client, userId);
    return client;
  }

  /**
   * Persistence listener. When the OAuth2 client refreshes (or is issued) tokens,
   * the new values are encrypted and written to the users table immediately.
   * A refresh token is written only when Google actually sends one.
   */
attachTokenListener(
  client: OAuth2Client,
  userId: string
): TokenListenerHandle {
  let pending: Promise<void> = Promise.resolve();

  client.on('tokens', (tokens) => {
    const fields = this.encryptFields(tokens);

    pending = pending
      .then(() => this.users.updateUserTokens(userId, fields))
      .catch((err: unknown) => {
        this.onPersistError(
          err instanceof Error
            ? err
            : new Error('token persist failed')
        );
      });
  });

  return {
    async flush() {
      await pending;
    },
  };
}

  /** users.watch on the Pub/Sub topic; stores the expiry (and, at login, the history ID). */
  async registerWatch(
    client: OAuth2Client,
    userId: string,
    opts: { storeHistoryId: boolean },
  ): Promise<{ expiration: Date; historyId: string | null }> {
    try {
      const gmail = google.gmail({ version: 'v1', auth: client });
      const res = await gmail.users.watch({
        userId: 'me',
        requestBody: { topicName: this.config.pubsubTopic, labelIds: [INBOX] },
      });
      const expirationMs = Number(res.data.expiration);
      if (!Number.isFinite(expirationMs)) {
        throw new ProviderError('upstream', 'users.watch returned no expiration');
      }
      const expiration = new Date(expirationMs);
      const historyId = res.data.historyId ?? null;
      await this.users.setWatch(userId, {
        expiration,
        ...(opts.storeHistoryId ? { historyId } : {}),
      });
      return { expiration, historyId };
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  private async exchange(
    client: OAuth2Client,
    code: string,
  ): Promise<{ tokens: Auth.Credentials; googleId: string; email: string }> {
    try {
      const { tokens } = await client.getToken(code);
      if (!tokens.id_token) {
        throw new Error('Google returned no id_token');
      }
      const ticket = await client.verifyIdToken({
        idToken: tokens.id_token,
        audience: this.config.clientId,
      });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.email) {
        throw new Error('id_token has no subject or email');
      }
      return { tokens, googleId: payload.sub, email: payload.email };
    } catch {
      // The underlying error may echo request details, so only a fixed message is kept.
      throw new ProviderError('token_exchange_failed', 'Token exchange failed');
    }
  }

  /** Encrypts only the token fields that are present, so absent ones keep their stored value. */
  private encryptFields(tokens: Auth.Credentials): EncryptedTokenFields {
    const key = this.config.encryptionKey;
    const fields: EncryptedTokenFields = {};
    if (tokens.access_token) fields.access_token_encrypted = encryptToken(tokens.access_token, key);
    if (tokens.refresh_token) fields.refresh_token_encrypted = encryptToken(tokens.refresh_token, key);
    if (tokens.expiry_date) fields.token_expires_at = new Date(tokens.expiry_date).toISOString();
    return fields;
  }
}

function toProviderTokens(tokens: Auth.Credentials): ProviderTokens {
  return {
    accessToken: tokens.access_token ?? null,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
  };
}
