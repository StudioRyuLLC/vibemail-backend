/** Hand-written `messages` row type (CONTRACT.md section 8). Primary key (user_id, id). */
export type MessageRow = {
  id: string;
  user_id: string;
  thread_id: string;
  history_id: string;
  /** timestamptz, ISO 8601 */
  internal_date: string;
  subject: string;
  from_address: string;
  to_addresses: string[];
  cc_addresses: string[];
  bcc_addresses: string[];
  rfc_message_id: string | null;
  in_reply_to: string | null;
  snippet: string;
  body_text: string | null;
  body_html: string | null;
  label_ids: string[];
  is_read: boolean;
  size_estimate: number;
  /** timestamptz, ISO 8601 */
  synced_at: string;
};
