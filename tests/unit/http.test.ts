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
