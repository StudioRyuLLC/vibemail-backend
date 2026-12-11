-- oauth_states: single-use, expiring OAuth `state` values stored when login begins.
-- No user row exists yet at that point, so this is a separate table.
-- Idempotent: safe to apply more than once.

create table if not exists public.oauth_states (
  state       text primary key,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default (now() + interval '10 minutes'),
  consumed_at timestamptz
);

create index if not exists oauth_states_expires_at_idx on public.oauth_states (expires_at);
