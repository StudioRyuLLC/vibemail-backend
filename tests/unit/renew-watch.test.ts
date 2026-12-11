import { createRenewWatchHandler } from '../../src/cron/renew-watch';
import { ProviderError } from '../../src/types/provider';
import { fakeUsers, makeUser } from '../helpers/fakes';

const SECRET = 'cron-secret';
const req = (authorization?: string) => ({ query: {}, cookies: {}, headers: authorization ? { authorization } : {} });

function setup(sessions: Record<string, () => Promise<{ expiresAt: Date; syncCursor: string | null }>>) {
  const users = fakeUsers([makeUser({ id: 'a' }), makeUser({ id: 'b' }), makeUser({ id: 'c' }), makeUser({ id: 'dead', needs_reauth: true })]);
  const errors: Error[] = [];
  const handle = createRenewWatchHandler({
    cronSecret: SECRET,
    users: users.repo,
    sessionFor: async (id) => ({ startNotifications: sessions[id]! }),
    onError: (e) => errors.push(e),
  });
  return { handle, users, errors };
}

describe('GET /api/cron/renew-watch', () => {
  it.each([[undefined], ['Bearer wrong'], ['Basic cron-secret']])('returns 401 with the envelope for %p', async (header) => {
    const t = setup({});
    const result = await t.handle(req(header));
    expect(result.status).toBe(401);
    expect(result.body).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    expect(t.users.log.watches).toEqual([]);
  });

  it('renews every active user, stores each expiry and never touches the history ID', async () => {
    const exp = new Date('2026-12-20T00:00:00.000Z');
    const ok = async () => ({ expiresAt: exp, syncCursor: '5' });
    const t = setup({ a: ok, b: ok, c: ok });
    const result = await t.handle(req(`Bearer ${SECRET}`));
    expect(result).toMatchObject({ status: 200, body: { renewed: 3, failed: 0 } });
    expect(t.users.log.watches).toEqual([['a', exp, undefined], ['b', exp, undefined], ['c', exp, undefined]]);
    expect(t.users.log.history).toEqual([]);
  });

  it('flags a dead refresh token, keeps going and reports the failure count', async () => {
    const exp = new Date('2026-12-20T00:00:00.000Z');
    const t = setup({
      a: async () => ({ expiresAt: exp, syncCursor: null }),
      b: async () => { throw new ProviderError('reauth_required', 'dead'); },
      c: async () => { throw new Error('network'); },
    });
    const result = await t.handle(req(`Bearer ${SECRET}`));
    expect(result.body).toEqual({ renewed: 1, failed: 2 });
    expect(t.users.log.reauth).toEqual([['b', true]]);
    expect(t.errors.map((e) => e.message)).toEqual(['network']);
    expect(t.users.log.watches.map((w) => w[0])).toEqual(['a']);
  });
});
