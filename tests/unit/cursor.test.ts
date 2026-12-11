import { InvalidCursorError, decodeCursor, encodeCursor } from '../../src/db/cursor';

describe('pagination cursor', () => {
  it('round-trips', () => {
    const cursor = { internalDate: '2026-01-02T03:04:05.000Z', id: '18c2f0a1b2c3d4e5' };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each([
    ['not base64 json', 'zzz'],
    ['wrong shape', Buffer.from('{"a":1}').toString('base64url')],
    ['non-ISO date', Buffer.from(JSON.stringify(['yesterday', 'abc'])).toString('base64url')],
    ['non-canonical date', Buffer.from(JSON.stringify(['2026-01-02', 'abc'])).toString('base64url')],
    ['injection in id', Buffer.from(JSON.stringify(['2026-01-02T03:04:05.000Z', 'a),id.gt.0'])).toString('base64url')],
    ['empty', ''],
  ])('rejects %s', (_name, encoded) => {
    expect(() => decodeCursor(encoded)).toThrow(InvalidCursorError);
  });
});
