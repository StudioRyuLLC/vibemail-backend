import { google, type Auth, type gmail_v1 } from 'googleapis';
import type { Message } from '../../types/message';
import {
  ProviderError,
  type ChangeSet,
  type ListMessagesParams,
  type ListMessagesResult,
  type MailProviderSession,
  type NotificationRegistration,
  type ProviderProfile,
  type ProviderTokens,
} from '../../types/provider';
import { INBOX, type SendInput } from '../../types/provider';
import { InvalidHeaderError, buildRawMessage } from '../../send/mime';
import { mapGoogleError } from './errors';
import { mapGmailMessage } from './mapper';

const FETCH_BATCH = 10;

export type GmailSessionDeps = {
  gmail?: gmail_v1.Gmail;
  now?: () => Date;
  /** Pub/Sub topic for users.watch (GOOGLE_PUBSUB_TOPIC). */
  pubsubTopic?: string;
};

/** One user's Gmail mailbox, always accessed through the OAuth 2 client. */
export class GmailSession
  implements MailProviderSession
{
  protected readonly gmail: gmail_v1.Gmail;
  protected readonly now: () => Date;
  private readonly pubsubTopic: string | undefined;

  constructor(
    protected readonly client: Auth.OAuth2Client,
    deps: GmailSessionDeps = {},
  ) {
    this.gmail = deps.gmail ?? google.gmail({ version: 'v1', auth: client });
    this.now = deps.now ?? (() => new Date());
    this.pubsubTopic = deps.pubsubTopic;
  }

  async getProfile(): Promise<ProviderProfile> {
    try {
      const { data } = await this.gmail.users.getProfile({ userId: 'me' });
      if (!data.emailAddress || !data.historyId) {
        throw new ProviderError('upstream', 'Gmail profile is incomplete');
      }
      return { emailAddress: data.emailAddress, syncCursor: data.historyId };
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  async listMessages({ label, limit, cursor }: ListMessagesParams): Promise<ListMessagesResult> {
    try {
      const { data } = await this.gmail.users.messages.list({
        userId: 'me',
        labelIds: [label],
        maxResults: limit,
        ...(cursor ? { pageToken: cursor } : {}),
      });
      const ids = (data.messages ?? []).flatMap((m) => (m.id ? [m.id] : []));
      const messages: Message[] = [];
      for (let i = 0; i < ids.length; i += FETCH_BATCH) {
        const batch = ids.slice(i, i + FETCH_BATCH);
        messages.push(...(await Promise.all(batch.map((id) => this.getMessage(id)))));
      }
      return { messages, nextCursor: data.nextPageToken ?? null };
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  async getMessage(id: string): Promise<Message> {
    try {
      const { data } = await this.gmail.users.messages.get({ userId: 'me', id, format: 'full' });
      return mapGmailMessage(data, this.now());
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  /** users.messages.send, then fetch the sent message in full. Any 4xx from Gmail means rejected. */
  async send(input: SendInput): Promise<Message> {
    try {
      const { data } = await this.gmail.users.messages.send({
        userId: 'me',
        requestBody: {
          raw: buildRawMessage(input),
          ...(input.threadId ? { threadId: input.threadId } : {}),
        },
      });
      if (!data.id) throw new ProviderError('upstream', 'Gmail returned no message id');
      return await this.getMessage(data.id);
    } catch (err) {
      if (err instanceof InvalidHeaderError) throw new ProviderError('rejected', err.message);
      const mapped = mapGoogleError(err);
      // A bad threadId or recipient is the sender's problem, not a missing message.
      throw mapped.kind === 'not_found' ? new ProviderError('rejected', 'Gmail rejected the message') : mapped;
    }
  }

  /** users.messages.modify: removes or adds the UNREAD label, then fetches the message. */
  async setRead(id: string, isRead: boolean): Promise<Message> {
    try {
      await this.gmail.users.messages.modify({
        userId: 'me',
        id,
        requestBody: isRead ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] },
      });
      return await this.getMessage(id);
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  /**
   * Changes since a stored history ID, via users.history.list. A 404 means the ID is
   * too old, reported as cursor_expired so the caller can run a full re-sync.
   */
  async getChanges(sinceCursor: string): Promise<ChangeSet> {
    const upsertIds = new Set<string>();
    const deletedIds = new Set<string>();
    let newCursor = sinceCursor;

    try {
      let pageToken: string | undefined;
      do {
        const { data } = await this.gmail.users.history.list({
          userId: 'me',
          startHistoryId: sinceCursor,
          historyTypes: ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved'],
          ...(pageToken ? { pageToken } : {}),
        });
        for (const record of data.history ?? []) {
          for (const id of idsOf(record.messagesAdded)) markChanged(id);
          for (const id of idsOf(record.labelsAdded)) markChanged(id);
          for (const id of idsOf(record.labelsRemoved)) markChanged(id);
          for (const id of idsOf(record.messagesDeleted)) {
            upsertIds.delete(id);
            deletedIds.add(id);
          }
        }
        if (data.historyId) newCursor = data.historyId;
        pageToken = data.nextPageToken ?? undefined;
      } while (pageToken);
    } catch (err) {
      if (statusOf(err) === 404) {
        throw new ProviderError('cursor_expired', 'The sync cursor is too old');
      }
      throw mapGoogleError(err);
    }

    function markChanged(id: string): void {
      deletedIds.delete(id);
      upsertIds.add(id);
    }

    const upserted: Message[] = [];
    for (const id of upsertIds) {
      try {
        upserted.push(await this.getMessage(id));
      } catch (err) {
        // Gone by the time we fetch it: treat as deleted.
        if (err instanceof ProviderError && err.kind === 'not_found') deletedIds.add(id);
        else throw err;
      }
    }
    return { upserted, deletedIds: [...deletedIds], newCursor };
  }

  /** users.watch on the Pub/Sub topic, limited to the inbox. Also used by the renewal job. */
  async startNotifications(): Promise<NotificationRegistration> {
    if (!this.pubsubTopic) throw new Error('GOOGLE_PUBSUB_TOPIC is not configured');
    try {
      const { data } = await this.gmail.users.watch({
        userId: 'me',
        requestBody: { topicName: this.pubsubTopic, labelIds: [INBOX] },
      });
      const expirationMs = Number(data.expiration);
      if (!Number.isFinite(expirationMs)) {
        throw new ProviderError('upstream', 'users.watch returned no expiration');
      }
      return { expiresAt: new Date(expirationMs), syncCursor: data.historyId ?? null };
    } catch (err) {
      throw mapGoogleError(err);
    }
  }

  onTokensUpdated(listener: (tokens: ProviderTokens) => void): void {
    this.client.on('tokens', (tokens) =>
      listener({
        accessToken: tokens.access_token ?? null,
        refreshToken: tokens.refresh_token ?? null,
        expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
      }),
    );
  }
}

function idsOf(entries: { message?: gmail_v1.Schema$Message }[] | undefined): string[] {
  return (entries ?? []).flatMap((e) => (e.message?.id ? [e.message.id] : []));
}

function statusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const shape = err as { code?: unknown; response?: { status?: number } };
  return shape.response?.status ?? (typeof shape.code === 'number' ? shape.code : undefined);
}
