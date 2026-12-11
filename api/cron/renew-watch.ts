import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../src/middleware/run';
import { getRenewWatch } from '../../src/providers/gmail/wire';

/** GET /api/cron/renew-watch: daily Gmail watch renewal, authenticated with CRON_SECRET. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'GET' }, (request) => getRenewWatch()(request));
}
