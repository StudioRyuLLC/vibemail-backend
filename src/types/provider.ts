/**
 * Provider abstraction (build unit 1). Every email provider implementation
 * must satisfy these interfaces. Nothing here may import or expose a
 * provider-specific type (no `googleapis` types).
 *
 * ProviderError kind -> contract error code (mapped in the API layer):
 *   reauth_required       -> GMAIL_REAUTH_REQUIRED (401)
 *   rate_limited          -> GMAIL_RATE_LIMITED (429, retryAfterSeconds)
 *   not_found             -> MESSAGE_NOT_FOUND (404)
 *   rejected              -> SEND_REJECTED (422)
 *   upstream              -> GMAIL_UPSTREAM_ERROR (502)
 *   token_exchange_failed -> OAuth callback redirect ?error=token_exchange_failed
 *   cursor_expired        -> not an API error: triggers a full re-sync
 */
import type { Message } from './message';

/** The provider-neutral name of the inbox label. */
export const INBOX = 'INBOX';

export type ProviderTokens = {
  accessToken: string | null;
  /** null when the provider issues none (Google only issues one on first consent). */
  refreshToken: string | null;
  expiresAt: Date | null;
};

export type ProviderProfile = {
  emailAddress: string;
  /** Opaque cursor for delta sync (Gmail: history ID). */
  syncCursor: string;
};

export type ListMessagesParams = {
  label: string;
  limit: number;
  cursor?: string;
};

export type ListMessagesResult = {
  messages: Message[];
  nextCursor: string | null;
};

export type SendInput = {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  bodyFormat: 'text' | 'html';
  threadId?: string;
  inReplyTo?: string;
};

export type ChangeSet = {
  /** Added or label-changed messages, already fetched. */
  upserted: Message[];
  deletedIds: string[];
  newCursor: string;
};

export type NotificationRegistration = {
  expiresAt: Date;
  /** Cursor at registration time, when the provider returns one. */
  syncCursor: string | null;
};

/** Operations on one user's mailbox. Created by MailProvider.forUser. */
export interface MailProviderSession {
  getProfile(): Promise<ProviderProfile>;
  /** Remote list, used by the initial sync. Postgres reads live in the repository. */
  listMessages(params: ListMessagesParams): Promise<ListMessagesResult>;
  getMessage(id: string): Promise<Message>;
  send(input: SendInput): Promise<Message>;
  setRead(id: string, isRead: boolean): Promise<Message>;
  /** Throws ProviderError('cursor_expired') when sinceCursor is too old. */
  getChanges(sinceCursor: string): Promise<ChangeSet>;
  /** Registers push notifications; also used by the renewal job. */
  startNotifications(): Promise<NotificationRegistration>;
  /** Called whenever the provider issues new tokens (e.g. an automatic refresh). */
  onTokensUpdated(listener: (tokens: ProviderTokens) => void): void;
}

/** Pre-login operations plus the per-user session factory. */
export interface MailProvider {
  getAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<ProviderTokens>;
  refreshAccessToken(refreshToken: string): Promise<ProviderTokens>;
  forUser(credentials: ProviderTokens): MailProviderSession;
}

export type ProviderErrorKind =
  | 'reauth_required'
  | 'rate_limited'
  | 'not_found'
  | 'rejected'
  | 'cursor_expired'
  | 'token_exchange_failed'
  | 'upstream';

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
