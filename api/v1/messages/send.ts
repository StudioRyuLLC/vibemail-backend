import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../../src/middleware/run';
import { getMessageHandlers } from '../../../src/providers/gmail/wire';

/** POST /api/v1/messages/send: send an email (bearer JWT). */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'POST', withBody: true }, (request) => getMessageHandlers().send(request));
}
