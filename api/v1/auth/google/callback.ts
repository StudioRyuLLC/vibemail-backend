import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../../../src/middleware/run';
import { getOAuthHandlers } from '../../../../src/providers/gmail/wire';

/** GET /api/v1/auth/google/callback: OAuth callback. Exempt from bearer auth. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'GET' }, (request) => getOAuthHandlers().callback(request));
}
