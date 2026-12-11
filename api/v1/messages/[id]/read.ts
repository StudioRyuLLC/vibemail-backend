import type { IncomingMessage, ServerResponse } from 'node:http';
import { runHandler } from '../../../../src/middleware/run';
import { getMessageHandlers } from '../../../../src/providers/gmail/wire';

const PATH = /\/messages\/([^/?#]+)\/read\/?(?:[?#]|$)/;

/** POST /api/v1/messages/:id/read: mark a message as read (bearer JWT). */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await runHandler(req, res, { method: 'POST' }, (request) => {
    const id = PATH.exec(req.url ?? '')?.[1];
    return getMessageHandlers().read({ ...request, params: id ? { id: decodeURIComponent(id) } : {} });
  });
}
