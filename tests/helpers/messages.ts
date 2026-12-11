import type { Message } from '../../src/types/message';

export function makeMessage(id: string, internalDate: string): Message {
  return {
    id, threadId: 't', historyId: '1', internalDate, subject: 's', from: 'a@x.com',
    to: ['b@x.com'], cc: [], bcc: [], rfcMessageId: null, inReplyTo: null, snippet: '',
    bodyText: null, bodyHtml: null, labelIds: ['INBOX'], isRead: true, sizeEstimate: 1,
    syncedAt: '2026-01-01T00:00:00.000Z',
  };
}
