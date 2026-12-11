import jwt from 'jsonwebtoken';
import {
  JWT_LIFETIME_SECONDS,
  buildErrorRedirect,
  buildSuccessRedirect,
  issueJwt,
  parseBearer,
  verifyJwt,
} from '../../src/middleware/jwt';

const secret = 'test-secret-that-is-at-least-32-characters-long';

describe('JWT issuance', () => {
  it('issues an HS256 token with sub and a 24 hour exp, and nothing else', () => {
    const decoded = jwt.decode(issueJwt('user-1', secret), { complete: true });
    expect(decoded?.header.alg).toBe('HS256');
    const payload = decoded?.payload as jwt.JwtPayload;
    expect(payload.sub).toBe('user-1');
    expect(payload.exp! - payload.iat!).toBe(JWT_LIFETIME_SECONDS);
    expect(Object.keys(payload).sort()).toEqual(['exp', 'iat', 'sub']);
  });

  it('verifies its own token and returns the user id', () => {
    expect(verifyJwt(issueJwt('user-1', secret), secret)).toBe('user-1');
  });

  it('rejects missing, malformed, badly signed and expired tokens', () => {
    expect(verifyJwt(undefined, secret)).toBeNull();
    expect(verifyJwt('not.a.jwt', secret)).toBeNull();
    expect(verifyJwt(issueJwt('user-1', secret), secret + 'x')).toBeNull();
    const expired = jwt.sign({}, secret, { algorithm: 'HS256', subject: 'user-1', expiresIn: -10 });
    expect(verifyJwt(expired, secret)).toBeNull();
  });

  it('rejects an unsigned (alg none) token', () => {
    const none = jwt.sign({ sub: 'user-1' }, '', { algorithm: 'none' });
    expect(verifyJwt(none, secret)).toBeNull();
  });

  it('refuses to run with a missing or short secret', () => {
    expect(() => issueJwt('user-1', undefined)).toThrow('not set');
    expect(() => issueJwt('user-1', 'short')).toThrow('at least');
  });

  it('parses a Bearer header', () => {
    expect(parseBearer('Bearer abc.def')).toBe('abc.def');
    expect(parseBearer('Basic abc')).toBeUndefined();
    expect(parseBearer(undefined)).toBeUndefined();
  });
});

describe('callback redirects', () => {
  it('puts the token in the URL fragment', () => {
    expect(buildSuccessRedirect('http://localhost:3001/', 'tok')).toBe('http://localhost:3001/inbox#token=tok');
  });

  it('builds the login error redirect', () => {
    expect(buildErrorRedirect('http://localhost:3001', 'invalid_state')).toBe(
      'http://localhost:3001/login?error=invalid_state',
    );
  });
});
