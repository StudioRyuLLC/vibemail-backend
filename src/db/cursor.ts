/** Opaque pagination cursor: the (internal_date, id) of the last row returned. */
export type Cursor = { internalDate: string; id: string };

export class InvalidCursorError extends Error {
  constructor() {
    super('Malformed cursor');
    this.name = 'InvalidCursorError';
  }
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.internalDate, cursor.id])).toString('base64url');
}

/**
 * Decodes and strictly validates a cursor. Its parts are later placed in a
 * PostgREST filter, so only a canonical ISO date and a plain id are accepted.
 */
export function decodeCursor(encoded: string): Cursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) throw new InvalidCursorError();
    const [internalDate, id] = parsed as unknown[];
    if (typeof internalDate !== 'string' || typeof id !== 'string') throw new InvalidCursorError();
    if (!ID_PATTERN.test(id)) throw new InvalidCursorError();
    const date = new Date(internalDate);
    if (Number.isNaN(date.getTime()) || date.toISOString() !== internalDate) {
      throw new InvalidCursorError();
    }
    return { internalDate, id };
  } catch {
    throw new InvalidCursorError();
  }
}
