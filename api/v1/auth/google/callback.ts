import type { IncomingMessage, ServerResponse } from 'node:http';
import { runGet } from '../../../../src/middleware/http';
import { getOAuthHandlers } from '../../../../src/providers/gmail/wire';

/** GET /api/v1/auth/google/callback: OAuth callback. Exempt from bearer auth. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runGet(req, res, (request) => getOAuthHandlers().callback(request));
}
