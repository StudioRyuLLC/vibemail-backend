import { createSupabaseMessageRepository } from '../../src/db/messages';
import { encodeCursor } from '../../src/db/cursor';
import { toRow } from '../../src/db/message-mapper';
import { makeMessage } from '../helpers/messages';
import { fakeSupabase } from '../helpers/fake-supabase';

describe('message repository', () => {
  it('upserts on (user_id, id) with snake_case rows', async () => {
    const { client, calls, tables } = fakeSupabase();
    await createSupabaseMessageRepository(client).upsertMany('u1', [makeMessage('m1', '2026-01-01T00:00:00.000Z')]);
    expect(tables).toEqual(['messages']);
    const upsert = calls.find((c) => c.method === 'upsert')!;
    expect(upsert.args[1]).toEqual({ onConflict: 'user_id,id' });
    expect((upsert.args[0] as { user_id: string }[])[0]).toMatchObject({ user_id: 'u1', id: 'm1', thread_id: 't' });
  });

  it('skips the database for empty writes', async () => {
    const { client, calls } = fakeSupabase();
    const repo = createSupabaseMessageRepository(client);
    await repo.upsertMany('u1', []);
    await repo.deleteMany('u1', []);
    expect(calls).toEqual([]);
  });

  it('lists newest first, scoped to the user and label, and returns no cursor on the last page', async () => {
    const rows = [makeMessage('b', '2026-01-02T00:00:00.000Z'), makeMessage('a', '2026-01-01T00:00:00.000Z')].map((m) => toRow('u1', m));
    const { client, calls } = fakeSupabase({ data: rows });
    const page = await createSupabaseMessageRepository(client).list('u1', { label: 'INBOX', limit: 5 });

    expect(page.messages.map((m) => m.id)).toEqual(['b', 'a']);
    expect(page.nextCursor).toBeNull();
    expect(calls).toEqual(expect.arrayContaining([
      { method: 'eq', args: ['user_id', 'u1'] },
      { method: 'contains', args: ['label_ids', ['INBOX']] },
      { method: 'order', args: ['internal_date', { ascending: false }] },
      { method: 'order', args: ['id', { ascending: false }] },
      { method: 'limit', args: [6] },
    ]));
    expect(calls.some((c) => c.method === 'or')).toBe(false);
  });

  it('returns a cursor for the last row when more rows exist, and resumes strictly after a cursor', async () => {
    const rows = ['c', 'b', 'a'].map((id, i) => toRow('u1', makeMessage(id, `2026-01-0${3 - i}T00:00:00.000Z`)));
    const first = fakeSupabase({ data: rows });
    const page = await createSupabaseMessageRepository(first.client).list('u1', { label: 'INBOX', limit: 2 });
    expect(page.messages.map((m) => m.id)).toEqual(['c', 'b']);
    expect(page.nextCursor).toBe(encodeCursor({ internalDate: '2026-01-02T00:00:00.000Z', id: 'b' }));

    const next = fakeSupabase({ data: [] });
    await createSupabaseMessageRepository(next.client).list('u1', { label: 'INBOX', limit: 2, cursor: page.nextCursor! });
    expect(next.calls.find((c) => c.method === 'or')!.args[0]).toBe(
      'internal_date.lt.2026-01-02T00:00:00.000Z,and(internal_date.eq.2026-01-02T00:00:00.000Z,id.lt.b)',
    );
  });

  it('rejects a malformed cursor before querying', async () => {
    const { client } = fakeSupabase();
    await expect(
      createSupabaseMessageRepository(client).list('u1', { label: 'INBOX', limit: 2, cursor: 'bad' }),
    ).rejects.toThrow('Malformed cursor');
  });

  it('surfaces database errors', async () => {
    const { client } = fakeSupabase({ error: { message: 'boom' } });
    await expect(createSupabaseMessageRepository(client).list('u1', { label: 'INBOX', limit: 1 })).rejects.toThrow('boom');
  });
});
