import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../../src/middleware/run';
import { getMessageHandlers } from '../../../src/providers/gmail/wire';

/** GET /api/v1/messages: list stored messages (bearer JWT). */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'GET' }, (request) => getMessageHandlers().list(request));
}
