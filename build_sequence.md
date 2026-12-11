# Vibemail Engine Build Sequence

Atomic build units, in order. Each unit is verified as described before the next one starts. Endpoint paths, authentication and error shapes are defined in [CONTRACT.md](CONTRACT.md); working rules are in [CLAUDE.md](CLAUDE.md).

1. **Provider abstraction interface.** Verified when TypeScript compiles clean in strict mode with no `any`, and the interface defines all required methods.
2. **Gmail OAuth layer with token persistence listener and JWT issuance.** Verified when the OAuth flow completes, a JWT is issued to the frontend, tokens are stored encrypted in Supabase, and refresh works without a token mismatch.
3. **Sync and read layer.** Verified when the initial sync fetches 50 messages, the message objects match the data model in CONTRACT.md exactly, and the list read returns them from Postgres with cursor pagination.
4. **Pub/Sub webhook receiver at `/webhook/gmail`, with the watch renewal job.** Verified when the webhook accepts a notification carrying the correct token, fetches the correct delta via history ID, returns `401` for a missing or wrong token, and re-runs the initial sync when the history ID is too old or missing, and when the renewal job (CONTRACT.md 4.6) re-registers the watch for every user, stores the new expiration, returns `401` without the correct `CRON_SECRET`, and skips a user with a dead refresh token.
5. **Send layer.** Verified when a message sends successfully via the Gmail API on behalf of an authenticated user and the sent message is stored.
6. **Vercel API function entry points.** Verified when all 4 endpoints, served under `/api/v1`, the webhook at `/webhook/gmail` and the renewal job at `/api/cron/renew-watch` respond correctly in local preview, and every endpoint except the OAuth callback, the webhook and the renewal job rejects a missing or invalid bearer token.
7. **Integration tests.** Verified when `npm test` runs the full Jest suite (ts-jest and Supertest) with no skipped tests against a live Supabase instance and exits with code 0.
