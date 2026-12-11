import type { IncomingMessage, ServerResponse } from 'node:http';

/** Framework-agnostic request/response shapes shared by the handlers. */
export type HandlerRequest = {
  query: Record<string, string | undefined>;
  cookies: Record<string, string>;
  /** Lower-cased header names. */
  headers?: Record<string, string | undefined>;
  /** Parsed JSON body, or undefined when there is none. */
  body?: unknown;
  /** Path parameters, e.g. the message id. */
  params?: Record<string, string>;
};

export type HandlerResult = {
  status: number;
  headers: Record<string, string | string[]>;
  /** Serialised as JSON when present. */
  body?: unknown;
};

const MAX_BODY_BYTES = 1024 * 1024;

export class BodyParseError extends Error {
  constructor() {
    super('Request body is not valid JSON');
    this.name = 'BodyParseError';
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new BodyParseError();
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BodyParseError();
  }
}

export async function toHandlerRequest(req: IncomingMessage, withBody = false): Promise<HandlerRequest> {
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

  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  }

  return { query, cookies, headers, ...(withBody ? { body: await readJsonBody(req) } : {}) };
}

export function sendResult(res: ServerResponse, result: HandlerResult): void {
  res.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  if (result.body === undefined) {
    res.end();
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(result.body));
}
