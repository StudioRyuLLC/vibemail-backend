import type { gmail_v1 } from 'googleapis';
import { mapGmailMessage, splitAddresses } from '../../src/providers/gmail/mapper';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const now = new Date('2026-02-01T00:00:00.000Z');

const raw: gmail_v1.Schema$Message = {
  id: 'm1',
  threadId: 't1',
  historyId: '900',
  internalDate: '1767225600000',
  labelIds: ['INBOX', 'UNREAD'],
  snippet: 'hello',
  sizeEstimate: 1234,
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'subject', value: 'Hi there' },
      { name: 'From', value: 'Ann <ann@example.com>' },
      { name: 'To', value: '"Doe, Bob" <bob@example.com>, cy@example.com' },
      { name: 'Cc', value: 'dee@example.com' },
      { name: 'Message-ID', value: '<abc@mail>' },
      { name: 'In-Reply-To', value: '<prev@mail>' },
    ],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: b64('plain body') } },
          { mimeType: 'text/html', body: { data: b64('<p>html body</p>') } },
        ],
      },
      { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64('attachment') } },
    ],
  },
};

describe('mapGmailMessage', () => {
  it('maps every field of the data model', () => {
    expect(mapGmailMessage(raw, now)).toEqual({
      id: 'm1',
      threadId: 't1',
      historyId: '900',
      internalDate: '2026-01-01T00:00:00.000Z',
      subject: 'Hi there',
      from: 'Ann <ann@example.com>',
      to: ['"Doe, Bob" <bob@example.com>', 'cy@example.com'],
      cc: ['dee@example.com'],
      bcc: [],
      rfcMessageId: '<abc@mail>',
      inReplyTo: '<prev@mail>',
      snippet: 'hello',
      bodyText: 'plain body',
      bodyHtml: '<p>html body</p>',
      labelIds: ['INBOX', 'UNREAD'],
      isRead: false,
      sizeEstimate: 1234,
      syncedAt: '2026-02-01T00:00:00.000Z',
    });
  });

  it('is read when UNREAD is absent, and defaults absent values', () => {
    const mapped = mapGmailMessage(
      { id: 'm2', threadId: 't', historyId: '1', internalDate: '0', labelIds: ['INBOX'], payload: {} },
      now,
    );
    expect(mapped.isRead).toBe(true);
    expect(mapped.subject).toBe('');
    expect(mapped.bodyText).toBeNull();
    expect(mapped.rfcMessageId).toBeNull();
    expect(mapped.snippet).toBe('');
  });

  it('reads a single-part body', () => {
    const mapped = mapGmailMessage(
      { id: 'm3', threadId: 't', historyId: '1', internalDate: '0', payload: { mimeType: 'text/plain', body: { data: b64('solo') } } },
      now,
    );
    expect(mapped.bodyText).toBe('solo');
    expect(mapped.labelIds).toEqual([]);
  });

  it('throws when required identifiers are missing', () => {
    expect(() => mapGmailMessage({ id: 'x' })).toThrow('missing');
  });
});

describe('splitAddresses', () => {
  it('handles null, quoted commas and extra whitespace', () => {
    expect(splitAddresses(null)).toEqual([]);
    expect(splitAddresses(' a@x.com ,  "L, F" <b@x.com> ')).toEqual(['a@x.com', '"L, F" <b@x.com>']);
  });
});
