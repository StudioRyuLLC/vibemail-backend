/**
 * Hand-written `users` row type (CONTRACT.md section 8). The schema session
 * checks the generated types in `types/database.ts` against this.
 */
export type UserRow = {
  id: string;
  google_id: string;
  email: string;
  /** AES-256-GCM payload, never plain text. */
  access_token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  /** timestamptz, ISO 8601 */
  token_expires_at: string | null;
  gmail_history_id: string | null;
  /** timestamptz, ISO 8601; from the users.watch response */
  gmail_watch_expiration: string | null;
  needs_reauth: boolean;
  created_at: string;
  updated_at: string;
};

/** Already-encrypted token columns. A key left undefined is not written. */
export type EncryptedTokenFields = {
  access_token_encrypted?: string | null;
  refresh_token_encrypted?: string | null;
  token_expires_at?: string | null;
};
