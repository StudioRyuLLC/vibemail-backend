import type { gmail_v1 } from 'googleapis';
import type { Message } from '../../types/message';

type Part = gmail_v1.Schema$MessagePart;

const UNREAD = 'UNREAD';

function headerValue(headers: gmail_v1.Schema$MessagePartHeader[], name: string): string | null {
  const wanted = name.toLowerCase();
  const found = headers.find((h) => h.name?.toLowerCase() === wanted);
  return found?.value ?? null;
}

/** Splits an address header on commas that are outside quotes and angle brackets. */
export function splitAddresses(value: string | null): string[] {
  if (!value) return [];
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  let depth = 0;
  for (const char of value) {
    if (char === '"') inQuotes = !inQuotes;
    else if (!inQuotes && char === '<') depth += 1;
    else if (!inQuotes && char === '>') depth = Math.max(0, depth - 1);
    if (char === ',' && !inQuotes && depth === 0) {
      if (current.trim()) out.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function decodeBody(part: Part): string | null {
  const data = part.body?.data;
  return data ? Buffer.from(data, 'base64url').toString('utf8') : null;
}

/** First non-attachment part of the given MIME type, searched depth first. */
function findBody(part: Part | undefined, mimeType: string): string | null {
  if (!part) return null;
  if (part.mimeType === mimeType && !part.filename) {
    const body = decodeBody(part);
    if (body !== null) return body;
  }
  for (const child of part.parts ?? []) {
    const found = findBody(child, mimeType);
    if (found !== null) return found;
  }
  return null;
}

/** Maps a `users.messages.get` (format=full) response to the neutral Message. */
export function mapGmailMessage(raw: gmail_v1.Schema$Message, now: Date = new Date()): Message {
  if (!raw.id || !raw.threadId || !raw.historyId || !raw.internalDate) {
    throw new Error('Gmail message is missing id, threadId, historyId or internalDate');
  }
  const headers = raw.payload?.headers ?? [];
  const labelIds = raw.labelIds ?? [];

  return {
    id: raw.id,
    threadId: raw.threadId,
    historyId: raw.historyId,
    internalDate: new Date(Number(raw.internalDate)).toISOString(),
    subject: headerValue(headers, 'Subject') ?? '',
    from: headerValue(headers, 'From') ?? '',
    to: splitAddresses(headerValue(headers, 'To')),
    cc: splitAddresses(headerValue(headers, 'Cc')),
    bcc: splitAddresses(headerValue(headers, 'Bcc')),
    rfcMessageId: headerValue(headers, 'Message-ID'),
    inReplyTo: headerValue(headers, 'In-Reply-To'),
    snippet: raw.snippet ?? '',
    bodyText: findBody(raw.payload, 'text/plain'),
    bodyHtml: findBody(raw.payload, 'text/html'),
    labelIds,
    isRead: !labelIds.includes(UNREAD),
    sizeEstimate: raw.sizeEstimate ?? 0,
    syncedAt: now.toISOString(),
  };
}
