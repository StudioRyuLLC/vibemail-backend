import type { SupabaseClient } from '@supabase/supabase-js';
import type { Message } from '../types/message';
import type { MessageRow } from '../types/message-row';
import { decodeCursor, encodeCursor } from './cursor';
import { fromRow, toRow } from './message-mapper';

export type ListQuery = {
  label: string;
  limit: number;
  /** Opaque cursor from a previous page. Throws InvalidCursorError if malformed. */
  cursor?: string;
};

export type ListPage = { messages: Message[]; nextCursor: string | null };

/** Access to the `messages` table. Every writer upserts on (user_id, id). */
export interface MessageRepository {
  upsertMany(userId: string, messages: Message[]): Promise<void>;
  deleteMany(userId: string, ids: string[]): Promise<void>;
  list(userId: string, query: ListQuery): Promise<ListPage>;
}

export function createSupabaseMessageRepository(client: SupabaseClient): MessageRepository {
  const table = () => client.from('messages');

  return {
    async upsertMany(userId, messages) {
      if (messages.length === 0) return;
      const { error } = await table().upsert(
        messages.map((m) => toRow(userId, m)),
        { onConflict: 'user_id,id' },
      );
      if (error) throw new Error(`messages upsert failed: ${error.message}`);
    },

    async deleteMany(userId, ids) {
      if (ids.length === 0) return;
      const { error } = await table().delete().eq('user_id', userId).in('id', ids);
      if (error) throw new Error(`messages delete failed: ${error.message}`);
    },

    async list(userId, { label, limit, cursor }) {
      let query = table()
        .select('*')
        .eq('user_id', userId)
        .contains('label_ids', [label])
        .order('internal_date', { ascending: false })
        .order('id', { ascending: false })
        .limit(limit + 1);

      if (cursor) {
        const after = decodeCursor(cursor);
        query = query.or(
          `internal_date.lt.${after.internalDate},` +
            `and(internal_date.eq.${after.internalDate},id.lt.${after.id})`,
        );
      }

      const { data, error } = await query.returns<MessageRow[]>();
      if (error) throw new Error(`messages list failed: ${error.message}`);

      const rows = data ?? [];
      const page = rows.slice(0, limit).map(fromRow);
      const last = page[page.length - 1];
      const nextCursor =
        rows.length > limit && last
          ? encodeCursor({ internalDate: last.internalDate, id: last.id })
          : null;
      return { messages: page, nextCursor };
    },
  };
}
