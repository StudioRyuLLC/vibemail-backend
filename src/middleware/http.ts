import type { IncomingMessage, ServerResponse } from 'node:http';

export type BodySource = 'platform' | 'stream' | 'none';

/** Framework-agnostic request/response shapes shared by the handlers. */
export type HandlerRequest = {
  query: Record<string, string | undefined>;
  cookies: Record<string, string>;
  /** Lower-cased header names. */
  headers?: Record<string, string | undefined>;
  /** Parsed JSON body, or undefined when there is none. */
  body?: unknown;
  /** Where the body came from, for diagnostics. Set only when a body was asked for. */
  bodySource?: BodySource;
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

type ReadBody = { body: unknown; bodySource: BodySource };

function parseJson(raw: string): unknown {
  const text = raw.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BodyParseError();
  }
}

function assertWithinLimit(bytes: number): void {
  if (bytes > MAX_BODY_BYTES) throw new BodyParseError();
}

/**
 * Vercel reads the stream before the handler runs and offers the result as a
 * lazy `req.body` getter, which throws on invalid JSON. Returns undefined when
 * the platform has no body to give.
 */
function platformBody(req: IncomingMessage): ReadBody | undefined {
  if (!('body' in req)) return undefined;
  assertWithinLimit(Number(req.headers['content-length'] ?? 0));

  let value: unknown;
  try {
    value = (req as IncomingMessage & { body?: unknown }).body;
  } catch {
    throw new BodyParseError();
  }
  if (value === undefined) return undefined;

  if (typeof value === 'string' || Buffer.isBuffer(value)) {
    if (value.length === 0) return undefined;
    assertWithinLimit(Buffer.byteLength(value));
    return { body: parseJson(value.toString()), bodySource: 'platform' };
  }
  assertWithinLimit(Buffer.byteLength(JSON.stringify(value)));
  return { body: value, bodySource: 'platform' };
}

async function readJsonBody(req: IncomingMessage): Promise<ReadBody> {
  const provided = platformBody(req);
  if (provided) return provided;

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    assertWithinLimit(size);
    chunks.push(buffer);
  }
  return {
    body: parseJson(Buffer.concat(chunks).toString('utf8')),
    bodySource: size > 0 ? 'stream' : 'none',
  };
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

  return { query, cookies, headers, ...(withBody ? await readJsonBody(req) : {}) };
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
