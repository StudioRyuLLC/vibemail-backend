import type { MessageRepository } from '../../src/db/messages';
import type { UserRepository } from '../../src/db/users';
import type { Message } from '../../src/types/message';
import type { UserRow } from '../../src/types/user';

export function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 'u1', google_id: 'g1', email: 'a@example.com', access_token_encrypted: null,
    refresh_token_encrypted: 'enc', token_expires_at: null, gmail_history_id: '100',
    gmail_watch_expiration: null, needs_reauth: false, created_at: '', updated_at: '',
    ...overrides,
  };
}

export function fakeUsers(users: UserRow[]) {
  const log = { history: [] as [string, string][], watches: [] as [string, Date, string | null | undefined][], reauth: [] as [string, boolean][] };
  const repo: UserRepository = {
    async upsertByGoogleId() { throw new Error('unused'); },
    async updateUserTokens() { /* unused */ },
    async getById(id) { return users.find((u) => u.id === id) ?? null; },
    async getByEmail(email) { return users.find((u) => u.email === email) ?? null; },
    async listActiveUserIds() { return users.filter((u) => !u.needs_reauth).map((u) => u.id); },
    async setHistoryId(id, h) { log.history.push([id, h]); },
    async setWatch(id, w) { log.watches.push([id, w.expiration, w.historyId]); },
    async setNeedsReauth(id, flag) { log.reauth.push([id, flag]); },
  };
  return { repo, log };
}

export function fakeMessages() {
  const log = { upserts: [] as Message[][], deletes: [] as string[][] };
  const repo: MessageRepository = {
    async upsertMany(_u, m) { log.upserts.push(m); },
    async deleteMany(_u, ids) { log.deletes.push(ids); },
    async list() { return { messages: [], nextCursor: null }; },
  };
  return { repo, log };
}
