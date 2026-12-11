import { errorResult } from './errors';
import type { HandlerRequest, HandlerResult } from './http';
import { parseBearer, verifyJwt } from './jwt';

export type AuthResult = { userId: string } | { failure: HandlerResult };

/**
 * JWT bearer middleware. Returns the user id (the token's `sub`), or the
 * UNAUTHENTICATED response for a missing, malformed, badly signed or expired token.
 */
export function authenticate(req: HandlerRequest, secret?: string): AuthResult {
  const userId = verifyJwt(parseBearer(req.headers?.authorization), secret);
  if (!userId) {
    return { failure: errorResult('UNAUTHENTICATED', 'A valid bearer token is required.') };
  }
  return { userId };
}

type Authed = (req: HandlerRequest, userId: string) => Promise<HandlerResult>;

/** Wraps a handler so it only runs for an authenticated user. */
export function withAuth(handler: Authed, secret?: string) {
  return async (req: HandlerRequest): Promise<HandlerResult> => {
    const auth = authenticate(req, secret);
    return 'failure' in auth ? auth.failure : handler(req, auth.userId);
  };
}
