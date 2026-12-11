import { randomBytes } from 'node:crypto';
import { decryptToken, encryptToken, parseEncryptionKey } from '../../src/providers/gmail/crypto';

const key = randomBytes(32);

describe('token encryption (AES-256-GCM)', () => {
  it('round-trips a token and never stores it in plain text', () => {
    const payload = encryptToken('ya29.secret-access-token', key);
    expect(payload).not.toContain('secret-access-token');
    expect(decryptToken(payload, key)).toBe('ya29.secret-access-token');
  });

  it('uses a fresh IV, so the same input encrypts differently', () => {
    expect(encryptToken('same', key)).not.toBe(encryptToken('same', key));
  });

  it('rejects tampered ciphertext', () => {
    const [v, iv, tag, ct] = encryptToken('token', key).split('.');
    const flipped = Buffer.from(ct!, 'base64');
    flipped[0] = flipped[0]! ^ 0xff;
    expect(() => decryptToken([v, iv, tag, flipped.toString('base64')].join('.'), key)).toThrow();
  });

  it('rejects the wrong key', () => {
    expect(() => decryptToken(encryptToken('token', key), randomBytes(32))).toThrow();
  });

  it('rejects a malformed payload', () => {
    expect(() => decryptToken('not-a-payload', key)).toThrow('Malformed');
  });

  it('requires a 32-byte base64 key', () => {
    expect(() => parseEncryptionKey(undefined)).toThrow('not set');
    expect(() => parseEncryptionKey(randomBytes(16).toString('base64'))).toThrow('32 bytes');
    expect(parseEncryptionKey(key.toString('base64'))).toEqual(key);
  });
});
