-- users: identity, encrypted Google refresh token, Gmail watch metadata.
-- Idempotent: safe to apply more than once.

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create table if not exists public.users (
  id                      uuid primary key default gen_random_uuid(),
  email                   text not null,
  google_sub              text not null,
  encrypted_refresh_token text,
  gmail_history_id        text,
  watch_expiration        timestamptz,
  watch_registered_at     timestamptz,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

comment on column public.users.encrypted_refresh_token is
  'Google refresh token encrypted by the engine with ENCRYPTION_KEY (app-side). Ciphertext only: iv + auth tag + data, encoded as text. Never readable by clients.';
comment on column public.users.gmail_history_id is
  'Latest Gmail history ID applied. NULL means the initial sync has not completed; the webhook re-runs it.';
comment on column public.users.watch_expiration is
  'Expiry of the Gmail users.watch registration. Renewal is out of scope; stored for a future renewal job.';

create unique index if not exists users_email_lower_key on public.users (lower(email));
create unique index if not exists users_google_sub_key on public.users (google_sub);
create index if not exists users_watch_expiration_idx
  on public.users (watch_expiration) where watch_expiration is not null;

drop trigger if exists users_set_updated_at on public.users;
create trigger users_set_updated_at
  before update on public.users
  for each row execute function public.set_updated_at();
