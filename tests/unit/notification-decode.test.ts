import { decodeNotification } from '../../src/webhook/gmail-webhook';

const body = (json: string) => ({ message: { data: Buffer.from(json).toString('base64url') } });
const decode = (historyId: string) =>
  decodeNotification(body(`{"emailAddress":"a@example.com","historyId":${historyId}}`));

describe('decodeNotification: historyId precision', () => {
  it.each([
    ['9876543210'],
    ['9007199254740993'], // Number.MAX_SAFE_INTEGER + 2: JSON.parse alone would round it
    ['18446744073709551615'], // largest unsigned 64-bit value
  ])('keeps every digit of the numeric value %s', (digits) => {
    expect(decode(digits)).toMatchObject({ ok: true, historyId: digits, historyIdType: 'number' });
  });

  it('keeps a string value unchanged', () => {
    expect(decode('"18446744073709551615"')).toMatchObject({
      ok: true,
      historyId: '18446744073709551615',
      historyIdType: 'string',
    });
  });

  it.each([['-1'], ['1.5'], ['1e3'], ['""'], ['null']])('rejects %s', (value) => {
    expect(decode(value)).toMatchObject({ ok: false, reason: 'schema_invalid' });
  });

  it('is not fooled by historyId text inside another string', () => {
    const json = '{"emailAddress":"x\\"historyId\\":1,@example.com","historyId":"5"}';
    expect(decodeNotification(body(json))).toMatchObject({ ok: true, historyId: '5', historyIdType: 'string' });
  });
});
