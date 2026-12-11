import type { Message } from '../types/message';
import type { MessageRow } from '../types/message-row';

export function toRow(userId: string, message: Message): MessageRow {
  return {
    id: message.id,
    user_id: userId,
    thread_id: message.threadId,
    history_id: message.historyId,
    internal_date: message.internalDate,
    subject: message.subject,
    from_address: message.from,
    to_addresses: message.to,
    cc_addresses: message.cc,
    bcc_addresses: message.bcc,
    rfc_message_id: message.rfcMessageId,
    in_reply_to: message.inReplyTo,
    snippet: message.snippet,
    body_text: message.bodyText,
    body_html: message.bodyHtml,
    label_ids: message.labelIds,
    is_read: message.isRead,
    size_estimate: message.sizeEstimate,
    synced_at: message.syncedAt,
  };
}

/** Timestamps are normalised to ISO 8601 UTC, whatever format Postgres returns. */
export function fromRow(row: MessageRow): Message {
  return {
    id: row.id,
    threadId: row.thread_id,
    historyId: row.history_id,
    internalDate: new Date(row.internal_date).toISOString(),
    subject: row.subject,
    from: row.from_address,
    to: row.to_addresses,
    cc: row.cc_addresses,
    bcc: row.bcc_addresses,
    rfcMessageId: row.rfc_message_id,
    inReplyTo: row.in_reply_to,
    snippet: row.snippet,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    labelIds: row.label_ids,
    isRead: row.is_read,
    sizeEstimate: row.size_estimate,
    syncedAt: new Date(row.synced_at).toISOString(),
  };
}
