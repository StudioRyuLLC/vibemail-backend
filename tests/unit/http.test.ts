import type { IncomingMessage } from 'node:http';
import { toHandlerRequest } from '../../src/middleware/http';

function fakeRequest(url: string, cookie?: string): IncomingMessage {
  return { url, headers: cookie ? { cookie } : {} } as unknown as IncomingMessage;
}

describe('toHandlerRequest', () => {
  it('parses the query string and cookies', () => {
    const req = toHandlerRequest(fakeRequest('/api/v1/auth/google/callback?code=a%2Fb&state=s', 'x=1; vm_oauth_state=abc'));
    expect(req.query).toEqual({ code: 'a/b', state: 's' });
    expect(req.cookies).toEqual({ x: '1', vm_oauth_state: 'abc' });
  });

  it('handles no query and no cookies', () => {
    expect(toHandlerRequest(fakeRequest('/'))).toEqual({ query: {}, cookies: {} });
  });
});
