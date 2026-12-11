import { InvalidHeaderError, buildRawMessage } from '../../src/send/mime';

const decode = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');
const base = { to: ['b@example.com'], subject: 'Hello', body: 'Hi there', bodyFormat: 'text' as const };

describe('buildRawMessage', () => {
  it('builds a base64url RFC 2822 text message', () => {
    const raw = buildRawMessage(base);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    const [head, body] = decode(raw).split('\r\n\r\n');
    expect(head!.split('\r\n')).toEqual([
      'To: b@example.com',
      'Subject: Hello',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
    ]);
    expect(Buffer.from(body!.trim(), 'base64').toString('utf8')).toBe('Hi there');
  });

  it('adds Cc, Bcc and html content type', () => {
    const text = decode(buildRawMessage({ ...base, to: ['a@x.com', 'b@x.com'], cc: ['c@x.com'], bcc: ['d@x.com'], bodyFormat: 'html' }));
    expect(text).toContain('To: a@x.com, b@x.com\r\n');
    expect(text).toContain('Cc: c@x.com\r\n');
    expect(text).toContain('Bcc: d@x.com\r\n');
    expect(text).toContain('Content-Type: text/html; charset="UTF-8"');
  });

  it('sets In-Reply-To and References for a reply', () => {
    const text = decode(buildRawMessage({ ...base, inReplyTo: '<orig@mail>', subject: 'Re: Hello' }));
    expect(text).toContain('In-Reply-To: <orig@mail>\r\n');
    expect(text).toContain('References: <orig@mail>\r\n');
  });

  it('encodes a non-ASCII subject as an RFC 2047 word and keeps a UTF-8 body', () => {
    const text = decode(buildRawMessage({ ...base, subject: 'Grüße ✓', body: 'Grüße ✓' }));
    const encoded = /Subject: =\?UTF-8\?B\?(.+)\?=/.exec(text)![1]!;
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('Grüße ✓');
  });

  it('wraps a long body at 76 characters', () => {
    const body = decode(buildRawMessage({ ...base, body: 'x'.repeat(500) })).split('\r\n\r\n')[1]!;
    expect(Math.max(...body.trim().split('\r\n').map((l) => l.length))).toBeLessThanOrEqual(76);
  });

  it.each([
    ['subject', { subject: 'a\r\nBcc: evil@x.com' }],
    ['to', { to: ['a@x.com\r\nBcc: evil@x.com'] }],
    ['cc', { cc: ['a@x.com\nX: y'] }],
    ['inReplyTo', { inReplyTo: '<a>\r\nBcc: e@x.com' }],
  ])('rejects header injection in %s', (_field, override) => {
    expect(() => buildRawMessage({ ...base, ...override })).toThrow(InvalidHeaderError);
  });
});
