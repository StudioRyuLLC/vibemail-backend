/** Message object returned by the API and stored in Postgres (CONTRACT.md section 3). */
export type Message = {
  id: string;
  threadId: string;
  historyId: string;
  /** ISO 8601 UTC */
  internalDate: string;
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  /** Populated only for messages the user sent. */
  bcc: string[];
  rfcMessageId: string | null;
  inReplyTo: string | null;
  snippet: string;
  bodyText: string | null;
  bodyHtml: string | null;
  labelIds: string[];
  isRead: boolean;
  sizeEstimate: number;
  /** ISO 8601 UTC */
  syncedAt: string;
};
