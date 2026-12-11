import type { SendInput } from '../types/provider';

export class InvalidHeaderError extends Error {
  constructor(field: string) {
    super(`Invalid characters in ${field}`);
    this.name = 'InvalidHeaderError';
  }
}

// Header values may not contain line breaks or other control characters (header injection).
const CONTROL = /[\u0000-\u001f\u007f]/;

function safe(value: string, field: string): string {
  if (CONTROL.test(value)) throw new InvalidHeaderError(field);
  return value;
}

/** RFC 2047 encoded-word for non-ASCII subjects; plain ASCII is left as is. */
function encodeSubject(subject: string): string {
  safe(subject, 'subject');
  return /^[\u0020-\u007e]*$/.test(subject)
    ? subject
    : `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

function wrap76(base64: string): string {
  return base64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

/**
 * Builds an RFC 2822 message and returns it base64url-encoded, the `raw` value
 * for users.messages.send. `From` is omitted: Gmail fills in the authenticated
 * account. A reply sets In-Reply-To and References from `inReplyTo`.
 */
export function buildRawMessage(input: SendInput): string {
  const list = (values: string[], field: string) => values.map((v) => safe(v, field)).join(', ');
  const headers: string[] = [`To: ${list(input.to, 'to')}`];
  if (input.cc?.length) headers.push(`Cc: ${list(input.cc, 'cc')}`);
  if (input.bcc?.length) headers.push(`Bcc: ${list(input.bcc, 'bcc')}`);
  headers.push(`Subject: ${encodeSubject(input.subject)}`);
  if (input.inReplyTo) {
    const id = safe(input.inReplyTo, 'inReplyTo');
    headers.push(`In-Reply-To: ${id}`, `References: ${id}`);
  }
  const type = input.bodyFormat === 'html' ? 'text/html' : 'text/plain';
  headers.push(
    'MIME-Version: 1.0',
    `Content-Type: ${type}; charset="UTF-8"`,
    'Content-Transfer-Encoding: base64',
  );

  const body = wrap76(Buffer.from(input.body, 'utf8').toString('base64'));
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body}\r\n`, 'utf8').toString('base64url');
}
