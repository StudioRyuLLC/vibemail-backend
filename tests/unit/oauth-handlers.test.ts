import jwt from 'jsonwebtoken';
import { createOAuthHandlers, STATE_COOKIE } from '../../src/providers/gmail/oauth-handlers';
import { verifyJwt } from '../../src/middleware/jwt';
import { ProviderError } from '../../src/types/provider';
import type { UserRow } from '../../src/types/user';

const secret = 'test-secret-that-is-at-least-32-characters-long';
const frontendUrl = 'http://localhost:3001';

function setup(
  handleCallback: (code: string) => Promise<UserRow> = async () => ({ id: 'user-1' } as UserRow),
  initialSync?: (userId: string) => Promise<unknown>,
) {
  const calls: string[] = [];
  const errors: Error[] = [];
  const handlers = createOAuthHandlers({
    auth: {
      initiateOAuth: (state = 'generated') => ({ url: `https://accounts.google.com/auth?state=${state}`, state }),
      handleCallback: async (code) => {
        calls.push(code);
        return handleCallback(code);
      },
    },
    frontendUrl,
    secureCookie: false,
    jwtSecret: secret,
    initialSync,
    generateState: () => 'state-abc',
    onError: (e) => errors.push(e),
  });
  return { handlers, calls, errors };
}

const cookieWith = (state: string) => ({ [STATE_COOKIE]: state });

describe('begin login', () => {
  it('redirects to Google and stores the state in an HttpOnly cookie', async () => {
    const result = await setup().handlers.begin();
    expect(result.status).toBe(302);
    expect(result.headers.Location).toBe('https://accounts.google.com/auth?state=state-abc');
    const setCookie = String(result.headers['Set-Cookie']);
    expect(setCookie).toContain(`${STATE_COOKIE}=state-abc`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(result.headers['Cache-Control']).toBe('no-store');
  });
});

describe('OAuth callback', () => {
  it('issues a JWT in the URL fragment on success and clears the state cookie', async () => {
    const { handlers, calls } = setup();
    const result = await handlers.callback({ query: { code: 'c', state: 'state-abc' }, cookies: cookieWith('state-abc') });

    expect(calls).toEqual(['c']);
    expect(result.status).toBe(302);
    const location = String(result.headers.Location);
    expect(location.startsWith(`${frontendUrl}/inbox#token=`)).toBe(true);
    expect(verifyJwt(location.split('#token=')[1], secret)).toBe('user-1');
    expect(jwt.decode(location.split('#token=')[1]!)).not.toHaveProperty('access_token');
    expect(String(result.headers['Set-Cookie'])).toContain('Max-Age=0');
    expect(result.headers['Cache-Control']).toBe('no-store');
  });

  it('redirects with access_denied when Google reports it, without exchanging', async () => {
    const { handlers, calls } = setup();
    const result = await handlers.callback({ query: { error: 'access_denied' }, cookies: {} });
    expect(result.headers.Location).toBe(`${frontendUrl}/login?error=access_denied`);
    expect(calls).toEqual([]);
  });

  it.each([
    ['missing state', { code: 'c' }, cookieWith('state-abc')],
    ['missing code', { state: 'state-abc' }, cookieWith('state-abc')],
    ['missing cookie', { code: 'c', state: 'state-abc' }, {}],
    ['mismatched state', { code: 'c', state: 'other' }, cookieWith('state-abc')],
  ])('redirects with invalid_state for %s, without exchanging', async (_name, query, cookies) => {
    const { handlers, calls } = setup();
    const result = await handlers.callback({ query, cookies });
    expect(result.headers.Location).toBe(`${frontendUrl}/login?error=invalid_state`);
    expect(calls).toEqual([]);
  });

  it('redirects with token_exchange_failed when the exchange fails, with no token', async () => {
    const { handlers } = setup(async () => {
      throw new ProviderError('token_exchange_failed', 'Token exchange failed');
    });
    const result = await handlers.callback({ query: { code: 'c', state: 'state-abc' }, cookies: cookieWith('state-abc') });
    expect(result.headers.Location).toBe(`${frontendUrl}/login?error=token_exchange_failed`);
    expect(String(result.headers.Location)).not.toContain('token=');
  });

  it('answers an unexpected failure with a redirect, never JSON, and reports it', async () => {
    const { handlers, errors } = setup(async () => {
      throw new Error('db down');
    });
    const result = await handlers.callback({ query: { code: 'c', state: 'state-abc' }, cookies: cookieWith('state-abc') });
    expect(result.status).toBe(302);
    expect(result.headers.Location).toBe(`${frontendUrl}/login?error=token_exchange_failed`);
    expect(errors.map((e) => e.message)).toEqual(['db down']);
  });

  it('runs the initial sync for the user, and a sync failure does not block login', async () => {
    const synced: string[] = [];
    const ok = setup(undefined, async (id) => { synced.push(id); });
    await ok.handlers.callback({ query: { code: 'c', state: 'state-abc' }, cookies: cookieWith('state-abc') });
    expect(synced).toEqual(['user-1']);

    const failing = setup(undefined, async () => { throw new Error('gmail down'); });
    const result = await failing.handlers.callback({ query: { code: 'c', state: 'state-abc' }, cookies: cookieWith('state-abc') });
    expect(String(result.headers.Location).startsWith(`${frontendUrl}/inbox#token=`)).toBe(true);
    expect(failing.errors.map((e) => e.message)).toEqual(['gmail down']);
  });
});
