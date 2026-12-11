-- messages: stored copy of Gmail messages. CONTRACT.md section 8.
-- Idempotent: safe to apply more than once.

create table if not exists public.messages (
  id              text not null,
  user_id         uuid not null references public.users (id) on delete cascade,
  thread_id       text not null,
  history_id      text not null,
  internal_date   timestamptz not null,
  subject         text not null default '',
  from_address    text not null default '',
  to_addresses    text[] not null default '{}',
  cc_addresses    text[] not null default '{}',
  bcc_addresses   text[] not null default '{}',
  rfc_message_id  text,
  in_reply_to     text,
  snippet         text not null default '',
  body_text       text,
  body_html       text,
  label_ids       text[] not null default '{}',
  is_read         boolean not null,
  size_estimate   integer not null default 0,
  synced_at       timestamptz not null default now(),
  primary key (user_id, id)
);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_is_read_matches_labels'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_is_read_matches_labels
      check (is_read = not ('UNREAD' = any (label_ids)));
  end if;
end
$$;

-- Cursor pagination: (internal_date, id) descending per user.
create index if not exists messages_user_date_id_idx
  on public.messages (user_id, internal_date desc, id desc);
-- Label filter: label_ids contains the requested label.
create index if not exists messages_label_ids_gin_idx
  on public.messages using gin (label_ids);
