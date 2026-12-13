import type { IncomingMessage, ServerResponse } from 'node:http';
import { errorResult } from '../../../../src/middleware/errors';
import { runHandler } from '../../../../src/middleware/run';
import { getOAuthHandlers } from '../../../../src/providers/gmail/wire';
import { ConfigError } from '../../../../src/types/config-error';

/**
 * GET /api/v1/auth/google: begin login. 302 to Google with the state cookie set.
 * Other methods get 405 METHOD_NOT_ALLOWED; a missing or invalid setting gets
 * 500 CONFIG_ERROR.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'GET' }, async () => {
    try {
      return await getOAuthHandlers().begin();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      console.error('oauth: configuration error:', err.message);
      return errorResult('CONFIG_ERROR', 'Sign-in is not configured on the server.');
    }
  });
}
