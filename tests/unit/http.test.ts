import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BodyParseError, toHandlerRequest } from '../../src/middleware/http';
import { runHandler } from '../../src/middleware/run';

function fakeRequest(url: string, opts: { cookie?: string; body?: string; method?: string } = {}): IncomingMessage {
  const stream = Readable.from(opts.body === undefined ? [] : [Buffer.from(opts.body)]) as unknown as IncomingMessage;
  stream.url = url;
  stream.method = opts.method ?? 'GET';
  stream.headers = opts.cookie ? { cookie: opts.cookie, Authorization: 'Bearer abc' } : { Authorization: 'Bearer abc' };
  return stream;
}

function fakeResponse() {
  const out = { status: 0, headers: {} as Record<string, unknown>, body: '' };
  const res = {
    set statusCode(v: number) { out.status = v; },
    setHeader: (n: string, v: unknown) => { out.headers[n] = v; },
    end: (b?: string) => { out.body = b ?? ''; },
  } as unknown as ServerResponse;
  return { res, out };
}

describe('toHandlerRequest', () => {
  it('parses the query string, cookies and lower-cased headers', async () => {
    const req = await toHandlerRequest(fakeRequest('/cb?code=a%2Fb&state=s', { cookie: 'x=1; vm_oauth_state=abc' }));
    expect(req.query).toEqual({ code: 'a/b', state: 's' });
    expect(req.cookies).toEqual({ x: '1', vm_oauth_state: 'abc' });
    expect(req.headers?.authorization).toBe('Bearer abc');
  });

  it('reads a JSON body only when asked', async () => {
    expect((await toHandlerRequest(fakeRequest('/', { body: '{"a":1}' }), true)).body).toEqual({ a: 1 });
    expect((await toHandlerRequest(fakeRequest('/', { body: '' }), true)).body).toBeUndefined();
    expect('body' in (await toHandlerRequest(fakeRequest('/', { body: '{"a":1}' })))).toBe(false);
  });

  it('rejects invalid JSON', async () => {
    await expect(toHandlerRequest(fakeRequest('/', { body: '{nope' }), true)).rejects.toBeInstanceOf(BodyParseError);
  });
});

describe('toHandlerRequest with a platform-provided body', () => {
  const MB = 1024 * 1024;
  /** The stream is already drained, as on Vercel; only req.body has the content. */
  const provided = (body: unknown, headers: Record<string, string> = {}) => {
    const req = fakeRequest('/', { method: 'POST' });
    Object.assign(req.headers, headers);
    return Object.assign(req, { body });
  };

  it.each([
    ['an object', { a: 1 }],
    ['a string', '{"a":1}'],
    ['a Buffer', Buffer.from('{"a":1}')],
  ])('uses %s', async (_label, body) => {
    const result = await toHandlerRequest(provided(body), true);
    expect(result.body).toEqual({ a: 1 });
    expect(result.bodySource).toBe('platform');
  });

  it.each([[undefined], [''], [Buffer.alloc(0)]])('reads the stream when the platform body is %p', async (empty) => {
    const req = Object.assign(fakeRequest('/', { body: '{"a":1}' }), { body: empty });
    const result = await toHandlerRequest(req, true);
    expect(result.body).toEqual({ a: 1 });
    expect(result.bodySource).toBe('stream');
  });

  it('reports no source when there is no body at all', async () => {
    const result = await toHandlerRequest(fakeRequest('/'), true);
    expect(result.body).toBeUndefined();
    expect(result.bodySource).toBe('none');
  });

  it('turns a platform getter that throws into a BodyParseError', async () => {
    const req = Object.defineProperty(fakeRequest('/'), 'body', {
      get() {
        throw new Error('Invalid JSON');
      },
    });
    await expect(toHandlerRequest(req, true)).rejects.toBeInstanceOf(BodyParseError);
  });

  it.each([
    ['an invalid JSON string', provided('{nope')],
    ['an oversized string', provided(JSON.stringify({ a: 'x'.repeat(MB) }))],
    ['an oversized Buffer', provided(Buffer.from(JSON.stringify({ a: 'x'.repeat(MB) })))],
    ['an oversized object', provided({ a: 'x'.repeat(MB) })],
    ['an oversized Content-Length', provided({ a: 1 }, { 'content-length': String(MB + 1) })],
  ])('rejects %s', async (_label, req) => {
    await expect(toHandlerRequest(req, true)).rejects.toBeInstanceOf(BodyParseError);
  });

  it('rejects an oversized stream', async () => {
    const req = fakeRequest('/', { body: JSON.stringify({ a: 'x'.repeat(MB) }) });
    await expect(toHandlerRequest(req, true)).rejects.toBeInstanceOf(BodyParseError);
  });

  it('leaves the body alone when it was not asked for', async () => {
    expect('body' in (await toHandlerRequest(provided({ a: 1 })))).toBe(false);
  });
});

describe('runHandler', () => {
  const ok = async () => ({ status: 200, headers: {}, body: { ok: true } });

  it('answers a wrong method with a 405 envelope and an Allow header', async () => {
    const { res, out } = fakeResponse();
    await runHandler(fakeRequest('/', { method: 'DELETE' }), res, { method: 'GET' }, ok);
    expect(out.status).toBe(405);
    expect(out.headers.Allow).toBe('GET');
    expect(JSON.parse(out.body)).toEqual({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use GET for this endpoint.' } });
  });

  it('answers an invalid JSON body with VALIDATION_FAILED', async () => {
    const { res, out } = fakeResponse();
    await runHandler(fakeRequest('/', { method: 'POST', body: '{' }), res, { method: 'POST', withBody: true }, ok);
    expect(out.status).toBe(400);
    expect(JSON.parse(out.body).error.code).toBe('VALIDATION_FAILED');
  });

  it('turns a thrown error into an INTERNAL_ERROR envelope without leaking its message', async () => {
    const { res, out } = fakeResponse();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await runHandler(fakeRequest('/'), res, { method: 'GET' }, async () => { throw new Error('secret detail'); });
    spy.mockRestore();
    expect(out.status).toBe(500);
    expect(out.body).not.toContain('secret detail');
    expect(JSON.parse(out.body).error.code).toBe('INTERNAL_ERROR');
  });

  it('sends a successful JSON body', async () => {
    const { res, out } = fakeResponse();
    await runHandler(fakeRequest('/'), res, { method: 'GET' }, ok);
    expect(out.status).toBe(200);
    expect(out.headers['Content-Type']).toContain('application/json');
    expect(JSON.parse(out.body)).toEqual({ ok: true });
  });
});
