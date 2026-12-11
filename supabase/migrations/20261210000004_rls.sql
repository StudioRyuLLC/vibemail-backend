-- RLS and grants. The service role bypasses RLS and performs every write.
-- Clients (authenticated) may only read their own rows; anon gets nothing.
-- Idempotent: safe to apply more than once.

alter table public.users        enable row level security;
alter table public.messages     enable row level security;
alter table public.oauth_states enable row level security;

-- Table privileges.
revoke all on public.users        from anon, authenticated;
revoke all on public.messages     from anon, authenticated;
revoke all on public.oauth_states from anon, authenticated;

-- users: column-level SELECT only, excluding encrypted_refresh_token.
grant select (id, email, google_sub, gmail_history_id, watch_expiration,
              watch_registered_at, created_at, updated_at)
  on public.users to authenticated;

grant select on public.messages to authenticated;

-- Policies (own rows only).
drop policy if exists users_select_own on public.users;
create policy users_select_own on public.users
  for select to authenticated
  using (id = (select auth.uid()));

drop policy if exists messages_select_own on public.messages;
create policy messages_select_own on public.messages
  for select to authenticated
  using (user_id = (select auth.uid()));

-- oauth_states: RLS enabled, no policies, no grants => service role only.
