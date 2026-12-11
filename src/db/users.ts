import type { SupabaseClient } from '@supabase/supabase-js';
import type { EncryptedTokenFields, UserRow } from '../types/user';

export type UpsertUserInput = {
  googleId: string;
  email: string;
  tokens: EncryptedTokenFields;
};

export type WatchFields = {
  expiration: Date;
  /** Written only when provided (login), never by the renewal job. */
  historyId?: string | null;
};

/** Access to the `users` table. The service role key is used by the implementation only. */
export interface UserRepository {
  /** Upserts on conflict google_id. Token fields left undefined keep their stored value. */
  upsertByGoogleId(input: UpsertUserInput): Promise<UserRow>;
  updateUserTokens(userId: string, tokens: EncryptedTokenFields): Promise<void>;
  getById(userId: string): Promise<UserRow | null>;
  setWatch(userId: string, watch: WatchFields): Promise<void>;
  setNeedsReauth(userId: string, needsReauth: boolean): Promise<void>;
}

export function createSupabaseUserRepository(client: SupabaseClient): UserRepository {
  const table = () => client.from('users');

  return {
    async upsertByGoogleId({ googleId, email, tokens }) {
      const row = {
        google_id: googleId,
        email,
        needs_reauth: false,
        ...tokens,
      };
      const { data, error } = await table()
        .upsert(row, { onConflict: 'google_id' })
        .select()
        .single<UserRow>();
      if (error) throw new Error(`users upsert failed: ${error.message}`);
      return data;
    },

    async updateUserTokens(userId, tokens) {
      const { error } = await table()
        .update({ ...tokens, updated_at: new Date().toISOString() })
        .eq('id', userId);
      if (error) throw new Error(`users token update failed: ${error.message}`);
    },

    async getById(userId) {
      const { data, error } = await table().select().eq('id', userId).maybeSingle<UserRow>();
      if (error) throw new Error(`users read failed: ${error.message}`);
      return data;
    },

    async setWatch(userId, { expiration, historyId }) {
      const update: Record<string, string | null> = {
        gmail_watch_expiration: expiration.toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (historyId !== undefined) update.gmail_history_id = historyId;
      const { error } = await table().update(update).eq('id', userId);
      if (error) throw new Error(`users watch update failed: ${error.message}`);
    },

    async setNeedsReauth(userId, needsReauth) {
      const { error } = await table()
        .update({ needs_reauth: needsReauth, updated_at: new Date().toISOString() })
        .eq('id', userId);
      if (error) throw new Error(`users reauth update failed: ${error.message}`);
    },
  };
}
