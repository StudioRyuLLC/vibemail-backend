import { secretsMatch } from '../../src/middleware/secret';

it('matches only identical non-empty secrets', () => {
  expect(secretsMatch('abc', 'abc')).toBe(true);
  expect(secretsMatch('abc', 'abd')).toBe(false);
  expect(secretsMatch('abc', 'abcd')).toBe(false);
  expect(secretsMatch(undefined, 'abc')).toBe(false);
  expect(secretsMatch('abc', undefined)).toBe(false);
  expect(secretsMatch('', '')).toBe(false);
});
