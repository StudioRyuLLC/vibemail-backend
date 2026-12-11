import { createClient } from '@supabase/supabase-js';
import { createSupabaseUserRepository } from '../../db/users';
import { GmailAuth, loadGmailAuthConfig } from './auth';
import { createOAuthHandlers } from './oauth-handlers';

type Handlers = ReturnType<typeof createOAuthHandlers>;
let cached: Handlers | undefined;

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Builds the OAuth handlers from environment variables, once per function instance. */
export function getOAuthHandlers(): Handlers {
  if (cached) return cached;

  const config = loadGmailAuthConfig();
  const supabase = createClient(need('SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false },
  });
  // Log messages only: error text from these paths never contains token values.
  const auth = new GmailAuth({
    config,
    users: createSupabaseUserRepository(supabase),
    onPersistError: (err) => console.error('oauth: token persist failed:', err.message),
    onWatchError: (err) => console.error('oauth: watch registration failed:', err.message),
  });

  cached = createOAuthHandlers({
    auth,
    frontendUrl: need('FRONTEND_URL'),
    secureCookie: config.redirectUri.startsWith('https://'),
    onError: (err) => console.error('oauth: callback failed:', err.message),
  });
  return cached;
}
