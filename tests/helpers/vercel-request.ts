import type { IncomingMessage, ServerResponse } from 'node:http';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Imitates Vercel's Node.js helpers: the request stream is read before the
 * handler runs, and the body is offered as a lazy `req.body` getter.
 */
export function withVercelBody(handler: Handler): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const contentType = req.headers['content-type'];
    const run = async (): Promise<void> => {
      const chunks: Buffer[] = [];
      // Without a Content-Type header Vercel leaves the stream unread.
      if (contentType !== undefined) for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      Object.defineProperty(req, 'body', {
        configurable: true,
        get(): unknown {
          const type = (contentType ?? 'text/plain').split(';')[0]!.trim();
          if (type === 'application/json') {
            return raw.length ? (JSON.parse(raw.toString()) as unknown) : {};
          }
          if (type === 'application/octet-stream') return raw;
          if (type === 'text/plain') return raw.toString();
          return undefined;
        },
      });
      await handler(req, res);
    };
    void run();
  };
}
