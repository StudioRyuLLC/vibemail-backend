-- Explicit CRUD privileges for the backend service role.
-- Preserve existing RLS policies and client restrictions.

grant select, insert, update, delete
    on table public.users
    to service_role;

grant select, insert, update, delete
    on table public.messages
    to service_role;

grant select, insert, update, delete
    on table public.oauth_states
    to service_role;