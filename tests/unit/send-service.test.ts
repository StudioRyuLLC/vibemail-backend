import { markRead, sendMessage } from '../../src/send/service';
import { createDbFromRepositories } from '../../src/db';
import { fakeMessages, fakeUsers } from '../helpers/fakes';
import { makeMessage } from '../helpers/messages';

describe('send layer', () => {
  it('sends on behalf of the user, stores the sent message and returns it', async () => {
    const stored = fakeMessages();
    const sent = { ...makeMessage('sent1', '2026-01-01T00:00:00.000Z'), labelIds: ['SENT'] };
    const send = jest.fn().mockResolvedValue(sent);
    const input = { to: ['b@x.com'], subject: 's', body: 'b', bodyFormat: 'text' as const };

    const result = await sendMessage({ userId: 'u1', session: { send }, db: createDbFromRepositories(fakeUsers([]).repo, stored.repo), input });

    expect(send).toHaveBeenCalledWith(input);
    expect(result).toBe(sent);
    expect(stored.log.upserts).toEqual([[sent]]);
  });

  it('does not store anything when Gmail rejects the send', async () => {
    const stored = fakeMessages();
    const send = jest.fn().mockRejectedValue(new Error('rejected'));
    await expect(
      sendMessage({ userId: 'u1', session: { send }, db: createDbFromRepositories(fakeUsers([]).repo, stored.repo), input: { to: ['b@x.com'], subject: '', body: 'b', bodyFormat: 'text' } }),
    ).rejects.toThrow('rejected');
    expect(stored.log.upserts).toEqual([]);
  });

  it('marks a message read and upserts the refreshed copy', async () => {
    const stored = fakeMessages();
    const updated = { ...makeMessage('m1', '2026-01-01T00:00:00.000Z'), isRead: true };
    const setRead = jest.fn().mockResolvedValue(updated);

    expect(await markRead({ userId: 'u1', session: { setRead }, db: createDbFromRepositories(fakeUsers([]).repo, stored.repo), id: 'm1' })).toBe(updated);
    expect(setRead).toHaveBeenCalledWith('m1', true);
    expect(stored.log.upserts).toEqual([[updated]]);
  });
});
