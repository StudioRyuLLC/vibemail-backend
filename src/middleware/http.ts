import type { IncomingMessage, ServerResponse } from 'node:http';

/** Framework-agnostic request/response shapes shared by the handlers. */
export type HandlerRequest = {
  query: Record<string, string | undefined>;
  cookies: Record<string, string>;
};

export type HandlerResult = {
  status: number;
  headers: Record<string, string | string[]>;
};

export function toHandlerRequest(req: IncomingMessage): HandlerRequest {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const query: Record<string, string | undefined> = {};
  url.searchParams.forEach((value, name) => {
    if (!(name in query)) query[name] = value;
  });

  const cookies: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return { query, cookies };
}

export function sendResult(res: ServerResponse, result: HandlerResult): void {
  res.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  res.end();
}

/** Runs a GET-only handler. Anything else gets 405. */
export async function runGet(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: HandlerRequest) => Promise<HandlerResult>,
): Promise<void> {
  if (req.method !== 'GET') {
    sendResult(res, { status: 405, headers: { Allow: 'GET' } });
    return;
  }
  sendResult(res, await handler(toHandlerRequest(req)));
}
