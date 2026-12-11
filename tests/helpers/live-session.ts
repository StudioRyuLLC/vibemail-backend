import type { MailProviderSession } from '../../src/types/provider';

/** A Gmail session whose every method is a jest mock. Gmail is the only mocked dependency. */
export type MockSession = { [K in keyof MailProviderSession]: jest.Mock };

export function mockSession(): MockSession {
  return {
    getProfile: jest.fn(),
    listMessages: jest.fn(),
    getMessage: jest.fn(),
    send: jest.fn(),
    setRead: jest.fn(),
    getChanges: jest.fn(),
    startNotifications: jest.fn(),
    onTokensUpdated: jest.fn(),
  };
}

export const asSession = (s: MockSession): MailProviderSession => s as unknown as MailProviderSession;
