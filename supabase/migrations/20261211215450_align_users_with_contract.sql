-- Align the users table with CONTRACT.md Section 8
-- and the Server Logic TypeScript UserRow model.
-- Preserve existing data, constraints and RLS policies.

-- 1. Rename existing columns.

alter table public.users
  rename column google_sub to google_id;

alter table public.users
  rename column encrypted_refresh_token to refresh_token_encrypted;

alter table public.users
  rename column watch_expiration to gmail_watch_expiration;

-- 2. Add missing columns.

alter table public.users
  add column access_token_encrypted text,
  add column token_expires_at timestamptz,
  add column needs_reauth boolean not null default false;

-- 3. Align index names with the renamed columns.

alter index public.users_google_sub_key
  rename to users_google_id_key;

alter index public.users_watch_expiration_idx
  rename to users_gmail_watch_expiration_idx;

-- 4. Document the new columns.

comment on column public.users.access_token_encrypted is
  'Google access token encrypted with AES-256-GCM. Never readable by clients.';

comment on column public.users.refresh_token_encrypted is
  'Google refresh token encrypted with AES-256-GCM. Never readable by clients.';

comment on column public.users.token_expires_at is
  'Expiration timestamp of the Google access token.';

comment on column public.users.needs_reauth is
  'True when the Google refresh token is invalid or revoked.';

comment on column public.users.gmail_watch_expiration is
  'Expiration of the Gmail watch registration, updated at login and renewal.';

-- 5. Preserve restricted client access.

revoke all on public.users from anon, authenticated;

grant select (
  id,
  email,
  google_id,
  gmail_history_id,
  gmail_watch_expiration,
  watch_registered_at,
  needs_reauth,
  created_at,
  updated_at
) on public.users to authenticated;

-- 6. Ensure backend CRUD privileges remain available.

grant select, insert, update, delete
  on public.users to service_role;