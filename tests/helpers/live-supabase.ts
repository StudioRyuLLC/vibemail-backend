import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseMessageRepository, type MessageRepository } from '../../src/db/messages';
import { createSupabaseUserRepository, type UserRepository } from '../../src/db/users';
import type { UserRow } from '../../src/types/user';

/**
 * Live Supabase fixtures. These suites run against a real dev instance, never a mock.
 * Credentials come from the environment (.env is read here, never printed). Every row
 * a test creates is tagged TEST_PREFIX and removed afterwards, so a shared dev database
 * keeps its other rows untouched.
 */
try {
  // Not process.loadEnvFile: Jest's sandboxed process object lacks it. Existing variables win.
  const parsed = parseEnv(readFileSync(path.join(__dirname, '..', '..', '.env'), 'utf8'));
  for (const [name, value] of Object.entries(parsed)) process.env[name] ??= value;
} catch {
  // No .env file: the variables may already be in the environment. liveClient() checks.
}

export const TEST_PREFIX = 'vm-test-';

export type Live = {
  client: SupabaseClient;
  users: UserRepository;
  messages: MessageRepository;
  /** Creates a tagged user and remembers it for cleanup. */
  createUser(overrides?: { email?: string; refreshTokenEncrypted?: string | null }): Promise<UserRow>;
  /** Removes every row the suite created (and any leftovers from a crashed run). */
  cleanup(): Promise<void>;
};

/** Fails loudly (never skips) when the live instance or its schema is not available. */
export async function connectLive(): Promise<Live> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      'Live Supabase tests need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example). They are never skipped.',
    );
  }
  const client = createClient(url, key, { auth: { persistSession: false } });

  for (const table of ['users', 'messages']) {
    // A real GET: a HEAD request to a missing table can come back without an error object.
    const { error, status } = await client.from(table).select('*').limit(1);
    if (error || status >= 400) {
      throw new Error(
        `Table "${table}" is not usable on the live instance (${error?.message ?? `HTTP ${status}`}). ` +
          'Apply the schema session draft migration to the dev database first (CONTRACT.md section 9).',
      );
    }
  }

  const users = createSupabaseUserRepository(client);
  const messages = createSupabaseMessageRepository(client);
  const created: string[] = [];

  const removeTagged = async () => {
    const { data } = await client.from('users').select('id').like('google_id', `${TEST_PREFIX}%`);
    const ids = [...new Set([...(data ?? []).map((r: { id: string }) => r.id), ...created])];
    if (ids.length === 0) return;
    await client.from('messages').delete().in('user_id', ids);
    await client.from('users').delete().in('id', ids);
    created.length = 0;
  };
  await removeTagged();

  return {
    client,
    users,
    messages,
    async createUser(overrides = {}) {
      const tag = randomUUID();
      const user = await users.upsertByGoogleId({
        googleId: `${TEST_PREFIX}${tag}`,
        email: overrides.email ?? `${TEST_PREFIX}${tag}@example.invalid`,
        tokens: { refresh_token_encrypted: overrides.refreshTokenEncrypted ?? null },
      });
      created.push(user.id);
      return user;
    },
    cleanup: removeTagged,
  };
}
