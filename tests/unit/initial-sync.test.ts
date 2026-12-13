import { INITIAL_SYNC_LIMIT, runInitialSync } from '../../src/sync/initial-sync';
import type { Message } from '../../src/types/message';
import { makeMessage } from '../helpers/messages';

describe('initial sync', () => {
  it('records the cursor first, then fetches 50 inbox messages and stores them', async () => {
    const order: string[] = [];
    const stored: Message[] = [];
    const result = await runInitialSync({
      userId: 'u1',
      session: {
        async getProfile() {
          order.push('profile');
          return { emailAddress: 'a@x.com', syncCursor: '777' };
        },
        async listMessages(params) {
          order.push(`list:${params.label}:${params.limit}`);
          return { messages: [makeMessage('m1', '2026-01-01T00:00:00.000Z')], nextCursor: null };
        },
      },
      db: {
        async updateHistoryId(id, history) { order.push(`history:${id}:${history}`); },
        async upsertMessage(_id, msgs) { order.push('upsert'); stored.push(...(Array.isArray(msgs) ? msgs : [msgs])); },
      },
    });

    expect(INITIAL_SYNC_LIMIT).toBe(50);
    expect(order).toEqual(['profile', 'history:u1:777', 'list:INBOX:50', 'upsert']);
    expect(result.stored).toBe(1);
    expect(stored.map((m) => m.id)).toEqual(['m1']);
  });
});
