import type { gmail_v1 } from 'googleapis';
import { mapGmailMessage, splitAddresses } from '../../src/providers/gmail/mapper';

type Raw = gmail_v1.Schema$Message;

const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');
const NOW = new Date('2026-03-01T12:00:00.000Z');

function raw(overrides: Raw = {}): Raw {
  return {
    id: 'm1',
    threadId: 't1',
    historyId: '900',
    internalDate: '1767225600000', // 2026-01-01T00:00:00.000Z
    snippet: 'snip',
    sizeEstimate: 321,
    labelIds: ['INBOX'],
    payload: { mimeType: 'text/plain', headers: [], body: { data: b64url('hi') } },
    ...overrides,
  };
}

const withHeaders = (headers: [string, string][], rest: Raw = {}) =>
  raw({
    ...rest,
    payload: {
      mimeType: 'text/plain',
      body: { data: b64url('x') },
      ...rest.payload,
      headers: headers.map(([name, value]) => ({ name, value })),
    },
  });

describe('base64url body decoding', () => {
  it('decodes url-safe characters (- and _) and missing padding', () => {
    // 0xfb 0xff 0xfe encodes to "+//+" in base64 and "-__-" in base64url.
    const text = 'ûÿþ ??>>';
    const data = b64url(text);
    expect(data).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain', body: { data } } }), NOW).bodyText).toBe(text);
  });

  it.each(['a', 'ab', 'abc', 'abcd'])('decodes unpadded input of every length (%s)', (text) => {
    const data = b64url(text);
    expect(data).not.toContain('=');
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain', body: { data } } }), NOW).bodyText).toBe(text);
  });

  it('decodes multi-byte UTF-8 (accents, CJK, emoji)', () => {
    const text = 'Grüße, 世界 👋';
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain', body: { data: b64url(text) } } }), NOW).bodyText).toBe(text);
  });

  it('keeps line breaks and returns null for a part without data', () => {
    const text = 'line1\r\nline2\n';
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain', body: { data: b64url(text) } } }), NOW).bodyText).toBe(text);
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain', body: {} } }), NOW).bodyText).toBeNull();
  });

  it('finds text and html parts in nested multipart messages', () => {
    const message = mapGmailMessage(
      raw({
        payload: {
          mimeType: 'multipart/mixed',
          parts: [
            {
              mimeType: 'multipart/alternative',
              parts: [
                { mimeType: 'text/plain', body: { data: b64url('plain body') } },
                { mimeType: 'text/html', body: { data: b64url('<p>html body</p>') } },
              ],
            },
          ],
        },
      }),
      NOW,
    );
    expect(message.bodyText).toBe('plain body');
    expect(message.bodyHtml).toBe('<p>html body</p>');
  });

  it('ignores attachments and returns null for the body type that is absent', () => {
    const message = mapGmailMessage(
      raw({
        payload: {
          mimeType: 'multipart/mixed',
          parts: [
            { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64url('attachment text') } },
            { mimeType: 'text/html', body: { data: b64url('<b>only html</b>') } },
          ],
        },
      }),
      NOW,
    );
    expect(message.bodyText).toBeNull();
    expect(message.bodyHtml).toBe('<b>only html</b>');
  });
});

describe('header extraction by name', () => {
  it('matches header names case-insensitively and picks the right header among many', () => {
    const message = mapGmailMessage(
      withHeaders([
        ['Received', 'from mx'],
        ['SUBJECT', 'Quarterly plan'],
        ['from', 'Ann <ann@example.com>'],
        ['X-Custom', 'ignored'],
        ['message-id', '<abc@mail.example.com>'],
        ['In-Reply-To', '<prev@mail.example.com>'],
      ]),
      NOW,
    );
    expect(message.subject).toBe('Quarterly plan');
    expect(message.from).toBe('Ann <ann@example.com>');
    expect(message.rfcMessageId).toBe('<abc@mail.example.com>');
    expect(message.inReplyTo).toBe('<prev@mail.example.com>');
  });

  it('uses the contract defaults when headers are absent', () => {
    const message = mapGmailMessage(withHeaders([]), NOW);
    expect(message).toMatchObject({
      subject: '',
      from: '',
      to: [],
      cc: [],
      bcc: [],
      rfcMessageId: null,
      inReplyTo: null,
    });
  });

  it('does not confuse Message-ID with In-Reply-To or References', () => {
    const message = mapGmailMessage(
      withHeaders([
        ['References', '<r1@x> <r2@x>'],
        ['In-Reply-To', '<r2@x>'],
      ]),
      NOW,
    );
    expect(message.rfcMessageId).toBeNull();
    expect(message.inReplyTo).toBe('<r2@x>');
  });

  it('treats a payload with no headers array as having no headers', () => {
    expect(mapGmailMessage(raw({ payload: { mimeType: 'text/plain' } }), NOW).subject).toBe('');
    expect(mapGmailMessage(raw({ payload: undefined }), NOW).bodyText).toBeNull();
  });
});

describe('from and to address mapping', () => {
  it('keeps the From header whole and splits To into a list', () => {
    const message = mapGmailMessage(
      withHeaders([
        ['From', '"Doe, Jane" <jane@example.com>'],
        ['To', 'a@example.com, "Smith, Bob" <bob@example.com>,  c@example.com '],
      ]),
      NOW,
    );
    expect(message.from).toBe('"Doe, Jane" <jane@example.com>');
    expect(message.to).toEqual(['a@example.com', '"Smith, Bob" <bob@example.com>', 'c@example.com']);
  });

  it('maps Cc and Bcc independently of To', () => {
    const message = mapGmailMessage(
      withHeaders([
        ['To', 'to@example.com'],
        ['Cc', 'cc1@example.com, cc2@example.com'],
        ['Bcc', 'secret@example.com'],
      ]),
      NOW,
    );
    expect(message.to).toEqual(['to@example.com']);
    expect(message.cc).toEqual(['cc1@example.com', 'cc2@example.com']);
    expect(message.bcc).toEqual(['secret@example.com']);
  });

  it('does not split on commas inside quotes or angle brackets and drops empties', () => {
    expect(splitAddresses('"A, B" <ab@x.com>, <c,d@x.com>,, ')).toEqual(['"A, B" <ab@x.com>', '<c,d@x.com>']);
    expect(splitAddresses(null)).toEqual([]);
    expect(splitAddresses('')).toEqual([]);
  });
});

describe('boolean derivation from labelIds', () => {
  it('is unread exactly when UNREAD is in labelIds', () => {
    expect(mapGmailMessage(raw({ labelIds: ['INBOX', 'UNREAD'] }), NOW).isRead).toBe(false);
    expect(mapGmailMessage(raw({ labelIds: ['UNREAD'] }), NOW).isRead).toBe(false);
    expect(mapGmailMessage(raw({ labelIds: ['INBOX'] }), NOW).isRead).toBe(true);
  });

  it('is read when there are no labels at all', () => {
    expect(mapGmailMessage(raw({ labelIds: [] }), NOW)).toMatchObject({ isRead: true, labelIds: [] });
    expect(mapGmailMessage(raw({ labelIds: undefined }), NOW)).toMatchObject({ isRead: true, labelIds: [] });
  });

  it('is case-sensitive and ignores other system labels', () => {
    expect(mapGmailMessage(raw({ labelIds: ['unread', 'STARRED', 'IMPORTANT', 'SENT'] }), NOW).isRead).toBe(true);
  });

  it('keeps labelIds as given', () => {
    expect(mapGmailMessage(raw({ labelIds: ['INBOX', 'UNREAD', 'Label_7'] }), NOW).labelIds).toEqual([
      'INBOX',
      'UNREAD',
      'Label_7',
    ]);
  });
});

describe('scalar fields', () => {
  it('converts internalDate epoch milliseconds to ISO 8601 UTC and stamps syncedAt', () => {
    const message = mapGmailMessage(raw(), NOW);
    expect(message.internalDate).toBe('2026-01-01T00:00:00.000Z');
    expect(message.syncedAt).toBe('2026-03-01T12:00:00.000Z');
  });

  it('defaults snippet to "" and sizeEstimate to 0', () => {
    expect(mapGmailMessage(raw({ snippet: undefined, sizeEstimate: undefined }), NOW)).toMatchObject({
      snippet: '',
      sizeEstimate: 0,
    });
  });

  it.each(['id', 'threadId', 'historyId', 'internalDate'] as const)('rejects a message without %s', (field) => {
    expect(() => mapGmailMessage(raw({ [field]: undefined }), NOW)).toThrow(/missing/);
  });
});
