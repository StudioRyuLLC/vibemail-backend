import jwt from 'jsonwebtoken';

/** Token lifetime from CONTRACT.md section 2. There is no refresh endpoint. */
export const JWT_LIFETIME_SECONDS = 24 * 60 * 60;
const MIN_SECRET_LENGTH = 32;

export type ErrorRedirectCode = 'access_denied' | 'invalid_state' | 'token_exchange_failed';

function requireSecret(secret: string | undefined): string {
  if (!secret) throw new Error('JWT_SECRET is not set');
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  }
  return secret;
}

/** Issues an HS256 JWT with the user id as `sub`. It carries no Google token or other secret. */
export function issueJwt(
  userId: string,
  secret: string | undefined = process.env.JWT_SECRET,
): string {
  return jwt.sign({}, requireSecret(secret), {
    algorithm: 'HS256',
    subject: userId,
    expiresIn: JWT_LIFETIME_SECONDS,
  });
}

/** Returns the user id (`sub`), or null for a missing, malformed, badly signed or expired token. */
export function verifyJwt(
  token: string | undefined,
  secret: string | undefined = process.env.JWT_SECRET,
): string | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, requireSecret(secret), { algorithms: ['HS256'] });
    return typeof payload === 'object' && typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Reads the token from an `Authorization: Bearer <jwt>` header value. */
export function parseBearer(header: string | undefined): string | undefined {
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

/** Success redirect. The token rides in the URL fragment so it never reaches a server log. */
export function buildSuccessRedirect(frontendUrl: string, token: string): string {
  return `${trimSlash(frontendUrl)}/inbox#token=${token}`;
}

export function buildErrorRedirect(frontendUrl: string, code: ErrorRedirectCode): string {
  return `${trimSlash(frontendUrl)}/login?error=${code}`;
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}
