import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  buildErrorRedirect,
  buildSuccessRedirect,
  issueJwt,
  type ErrorRedirectCode,
} from '../../middleware/jwt';
import type { HandlerRequest, HandlerResult } from '../../middleware/http';
import type { GmailAuth } from './auth';

export const STATE_COOKIE = 'vm_oauth_state';
const STATE_COOKIE_PATH = '/api/v1/auth/google';
const STATE_MAX_AGE_SECONDS = 10 * 60;

export type OAuthHandlerDeps = {
  auth: Pick<GmailAuth, 'getAuthUrl' | 'handleCallback'>;
  frontendUrl: string;
  /** Add the Secure cookie flag (true whenever the redirect URI is https). */
  secureCookie: boolean;
  jwtSecret?: string;
  /** One-time initial sync at the end of the callback. A failure never blocks login. */
  initialSync?: (userId: string) => Promise<unknown>;
  generateState?: () => string;
  /** Called with a short reason for unexpected failures. Never receives tokens. */
  onError?: (err: Error) => void;
};

export function createOAuthHandlers(deps: OAuthHandlerDeps) {
  const generateState = deps.generateState ?? (() => randomBytes(32).toString('base64url'));
  const onError = deps.onError ?? (() => undefined);

  const cookie = (value: string, maxAge: number): string =>
    `${STATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=${STATE_COOKIE_PATH}; Max-Age=${maxAge}` +
    (deps.secureCookie ? '; Secure' : '');

  const failure = (code: ErrorRedirectCode): HandlerResult => ({
    status: 302,
    headers: {
      Location: buildErrorRedirect(deps.frontendUrl, code),
      'Cache-Control': 'no-store',
      'Set-Cookie': cookie('', 0),
    },
  });

  return {
    /** GET /api/v1/auth/google: stores a fresh state in a cookie and sends the user to Google. */
    async begin(): Promise<HandlerResult> {
      const state = generateState();
      return {
        status: 302,
        headers: {
          Location: deps.auth.getAuthUrl(state),
          'Cache-Control': 'no-store',
          'Set-Cookie': cookie(state, STATE_MAX_AGE_SECONDS),
        },
      };
    },

    /** GET /api/v1/auth/google/callback: always answers with a redirect, never JSON. */
    async callback(req: HandlerRequest): Promise<HandlerResult> {
      if (req.query.error === 'access_denied') return failure('access_denied');

      const { code, state } = req.query;
      if (!code || !state || !statesMatch(state, req.cookies[STATE_COOKIE])) {
        return failure('invalid_state');
      }

      try {
        const user = await deps.auth.handleCallback(code);
        try {
          await deps.initialSync?.(user.id);
        } catch (err) {
          // The webhook recovery rule retries a missing sync (CONTRACT.md 4.5).
          onError(err instanceof Error ? err : new Error('initial sync failed'));
        }
        const token = issueJwt(user.id, deps.jwtSecret);
        return {
          status: 302,
          headers: {
            Location: buildSuccessRedirect(deps.frontendUrl, token),
            'Cache-Control': 'no-store',
            'Set-Cookie': cookie('', 0),
          },
        };
      } catch (err) {
        // The contract has no other redirect code, so unexpected failures use this one.
        onError(err instanceof Error ? err : new Error('oauth callback failed'));
        return failure('token_exchange_failed');
      }
    },
  };
}

function statesMatch(state: string, stored: string | undefined): boolean {
  if (!stored) return false;
  const a = Buffer.from(state);
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}
