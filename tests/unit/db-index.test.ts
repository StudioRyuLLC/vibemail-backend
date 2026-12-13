import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../types/database';
import { createDb, type MessageRow, type UserRow } from '../../src/db';
import type { MessageRow as HandMessageRow } from '../../src/types/message-row';
import type { UserRow as HandUserRow } from '../../src/types/user';
import { makeMessage } from '../helpers/messages';

// Compile-time guard: the generated rows must stay assignable to the hand-written ones.
const _users: HandUserRow = {} as UserRow;
const _messages: HandMessageRow = {} as MessageRow;
const _insert: Database['public']['Tables']['messages']['Insert'] = {} as HandMessageRow;
void [_users, _messages, _insert];

function fakeClient() {
  const calls: { table: string; op: string; arg: unknown; opts?: unknown; eq?: [string, unknown] }[] = [];
  const builder = (table: string) => {
    const call: (typeof calls)[number] = { table, op: '', arg: undefined };
    calls.push(call);
    const chain = {
      upsert: (arg: unknown, opts: unknown) => ((call.op = 'upsert'), (call.arg = arg), (call.opts = opts), Promise.resolve({ error: null })),
      update: (arg: unknown) => ((call.op = 'update'), (call.arg = arg), chain),
      eq: (col: string, val: unknown) => {
        call.eq = [col, val];
        return Object.assign(Promise.resolve({ error: null }), { maybeSingle: chain.maybeSingle });
      },
      select: () => chain,
      maybeSingle: () => Promise.resolve({ data: { id: 'u1' }, error: null }),
    };
    return chain;
  };
  return { client: { from: builder } as unknown as SupabaseClient, calls };
}

describe('createDb', () => {
  it('upsertMessage upserts on (user_id, id) and maps from/to to from_address/to_addresses', async () => {
    const { client, calls } = fakeClient();
    await createDb(client).upsertMessage('u1', makeMessage('m1', '2026-01-01T00:00:00.000Z'));
    expect(calls[0]).toMatchObject({ table: 'messages', op: 'upsert', opts: { onConflict: 'user_id,id' } });
    expect((calls[0]!.arg as MessageRow[])[0]).toMatchObject({ user_id: 'u1', id: 'm1', from_address: 'a@x.com', to_addresses: ['b@x.com'] });
  });

  it('getUser reads the users table by id', async () => {
    const { client } = fakeClient();
    expect(await createDb(client).getUser('u1')).toEqual({ id: 'u1' });
  });

  it('updateUserTokens writes the encrypted fields for the user', async () => {
    const { client, calls } = fakeClient();
    await createDb(client).updateUserTokens('u1', { access_token_encrypted: 'v1.a', refresh_token_encrypted: 'v1.r', token_expires_at: '2030-01-01T00:00:00.000Z' });
    expect(calls[0]).toMatchObject({ table: 'users', op: 'update', eq: ['id', 'u1'] });
    expect(calls[0]!.arg).toMatchObject({ access_token_encrypted: 'v1.a', refresh_token_encrypted: 'v1.r', token_expires_at: '2030-01-01T00:00:00.000Z' });
  });

  it('updateHistoryId writes gmail_history_id', async () => {
    const { client, calls } = fakeClient();
    await createDb(client).updateHistoryId('u1', '777');
    expect(calls[0]!.arg).toMatchObject({ gmail_history_id: '777' });
  });

  it('updateWatchExpiry writes gmail_watch_expiration and leaves the history id alone', async () => {
    const { client, calls } = fakeClient();
    await createDb(client).updateWatchExpiry('u1', new Date(1_900_000_000_000));
    expect(calls[0]!.arg).toMatchObject({ gmail_watch_expiration: new Date(1_900_000_000_000).toISOString() });
    expect(calls[0]!.arg).not.toHaveProperty('gmail_history_id');
  });
});
