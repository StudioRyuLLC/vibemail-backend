import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../src/middleware/run';
import { getWebhook } from '../../src/providers/gmail/wire';

/**
 * POST /webhook/gmail (rewritten to /api/webhook/gmail by vercel.json): Pub/Sub push.
 * Outside /api/v1 and exempt from bearer auth. It is verified by ?token=, which is never logged.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'POST', withBody: true }, (request) => getWebhook()(request));
}
