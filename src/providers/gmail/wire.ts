import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createDb, type Db } from '../../db';
import type { MessageRepository } from '../../db/messages';
import type { UserRepository } from '../../db/users';
import { createRenewWatchHandler } from '../../cron/renew-watch';
import { createMessageHandlers } from '../../middleware/messages';
import { runInitialSync } from '../../sync/initial-sync';
import { createGmailWebhook } from '../../webhook/gmail-webhook';
import { GmailAuth, loadGmailAuthConfig } from './auth';
import { ConfigError } from '../../types/config-error';
import { createOAuthHandlers } from './oauth-handlers';
import { createSessionFactory, type SessionFactory } from './provider';

export type Services = {
  db: Db;
  users: UserRepository;
  messages: MessageRepository;
  auth: GmailAuth;
  sessionFor: SessionFactory;
  frontendUrl: string;
  redirectUri: string;
};

let services: Services | undefined;
let supabase: SupabaseClient | undefined;

export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new ConfigError(`${name} is not set`);
  return value;
}

/** Builds the shared services from environment variables, once per function instance. */
export function getServices(): Services {
  if (services) return services;

  const config = loadGmailAuthConfig();
  supabase = createClient(need('SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false },
  });
  const db = createDb(supabase);
  const users = db.users;
  // Log messages only: error text from these paths never contains token values.
  const auth = new GmailAuth({
    config,
    users,
    onPersistError: (err) => console.error('oauth: token persist failed:', err.message),
    onWatchError: (err) => console.error('oauth: watch registration failed:', err.message),
  });
  services = {
    db,
    users,
    messages: db.messages,
    auth,
    sessionFor: createSessionFactory(auth, config.pubsubTopic),
    frontendUrl: need('FRONTEND_URL'),
    redirectUri: config.redirectUri,
  };
  return services;
}

type Handlers = ReturnType<typeof createOAuthHandlers>;
let oauthHandlers: Handlers | undefined;

export function getOAuthHandlers(): Handlers {
  if (oauthHandlers) return oauthHandlers;
  const s = getServices();
  oauthHandlers = createOAuthHandlers({
    auth: s.auth,
    frontendUrl: s.frontendUrl,
    secureCookie: s.redirectUri.startsWith('https://'),
    initialSync: async (userId) =>
      runInitialSync({
        userId,
        session: await s.sessionFor(userId),
        db: s.db,
      }),
    onError: (err) => console.error('oauth: callback step failed:', err.message),
  });
  return oauthHandlers;
}

let messageHandlers: ReturnType<typeof createMessageHandlers> | undefined;

/** The three bearer-authenticated message endpoints. */
export function getMessageHandlers(): ReturnType<typeof createMessageHandlers> {
  if (messageHandlers) return messageHandlers;
  const s = getServices();
  messageHandlers = createMessageHandlers({ messages: s.messages, db: s.db, sessionFor: s.sessionFor });
  return messageHandlers;
}

let webhook: ReturnType<typeof createGmailWebhook> | undefined;

/** Pub/Sub receiver. Error reports carry short reasons only, never the request URL. */
export function getWebhook(): ReturnType<typeof createGmailWebhook> {
  if (webhook) return webhook;
  const s = getServices();
  webhook = createGmailWebhook({
    verificationToken: need('GOOGLE_PUBSUB_VERIFICATION_TOKEN'),
    users: s.users,
    db: s.db,
    sessionFor: s.sessionFor,
    onError: (err) => console.error('webhook:', err.message),
    onInfo: (line) => console.log('webhook:', line),
  });
  return webhook;
}

let renewWatch: ReturnType<typeof createRenewWatchHandler> | undefined;

export function getRenewWatch(): ReturnType<typeof createRenewWatchHandler> {
  if (renewWatch) return renewWatch;
  const s = getServices();
  renewWatch = createRenewWatchHandler({
    cronSecret: need('CRON_SECRET'),
    users: s.users,
    sessionFor: s.sessionFor,
    onError: (err) => console.error('cron: watch renewal failed:', err.message),
  });
  return renewWatch;
}
