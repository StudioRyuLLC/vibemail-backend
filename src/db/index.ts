import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../types/database';
import type { Message } from '../types/message';
import { createSupabaseMessageRepository, type MessageRepository } from './messages';
import { createSupabaseUserRepository, type UserRepository } from './users';

/** Row shapes come from the generated types (owned by the schema session). */
export type UserRow = Database['public']['Tables']['users']['Row'];
export type MessageRow = Database['public']['Tables']['messages']['Row'];

/**
 * The database layer. Build it with a supabase-js client created from the service
 * role key; every write goes through that client. Thin wrappers over the
 * repositories, so there is one implementation of each query.
 *
 * Contract names are used where the request used shorthand: messages conflict on
 * (user_id, id), the history column is users.gmail_history_id, and there is no
 * watch_resource_id column.
 */
export function createDb(client: SupabaseClient) {
  return createDbFromRepositories(createSupabaseUserRepository(client), createSupabaseMessageRepository(client));
}

/** The same layer over any repositories (tests pass in-memory ones). */
export function createDbFromRepositories(users: UserRepository, messages: MessageRepository) {
  return {
    users,
    messages,

    /** Upserts one message, or a batch in one round trip, on (user_id, id). Message.from and .to map to from_address and to_addresses. */
    upsertMessage: (userId: string, message: Message | Message[]): Promise<void> =>
      messages.upsertMany(userId, Array.isArray(message) ? message : [message]),

    deleteMessages: (userId: string, ids: string[]): Promise<void> => messages.deleteMany(userId, ids),

    getUser: (userId: string) => users.getById(userId),

    /** Writes already-encrypted tokens and expiry. Used by the token persistence listener. */
    updateUserTokens: users.updateUserTokens,

    /** Stores the new gmail_history_id after a sync. */
    updateHistoryId: users.setHistoryId,

    /** Stores gmail_watch_expiration after a watch renewal. */
    updateWatchExpiry: (userId: string, expiration: Date): Promise<void> => users.setWatch(userId, { expiration }),
  };
}

export type Db = ReturnType<typeof createDb>;
