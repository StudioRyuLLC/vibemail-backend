# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A data liberation sync engine. It extracts Gmail data through OAuth 2 into Supabase and exposes a REST API under `/api/v1`, deployed as Vercel serverless functions.

## Stack

Node 24, TypeScript in strict mode, Google APIs (`googleapis`), the Supabase JS client, Jest with Supertest, Vercel.

## State of the repo

Units 1 to 6 are built and unit-tested with mocked Gmail and mocked Supabase; unit 7 (live-Supabase integration) and the manual end-to-end check are not done, and no `users` or `messages` migration exists yet (the schema session owns it). [CONTRACT.md](CONTRACT.md) is the source of truth for endpoints, errors, data model, acceptance criteria and the 2-session sequencing rule, and [build_sequence.md](build_sequence.md) lists the 7 atomic build units with their verification. Read both before writing code, and update them in the same change if an implementation decision departs from them.

## Commands

Scripts in `package.json`: `dev`, `build`, `test` (`jest --runInBand`), `db:push` and `db:types`. `jest.config.js` runs ts-jest over `tests/`. `src/index.ts` (the `dev` entry) does not exist yet. Installed tooling: `typescript` 5.9 (strict, `rootDir: .` so `api/` can import from `src/`, includes `src` and `api`, so `npm run build` writes to `dist/src` and `dist/api`), `jest` with `ts-jest` and `supertest`, `vercel`, `supabase-js`, `googleapis`.

```powershell
npm test                                  # full suite; must exit 0 before the schema merges
npx jest path/to/file.test.ts -t "name"   # single test
npm run build                             # tsc compile to dist/
npm run dev                               # ts-node src/index.ts
npx tsc --noEmit                          # type check only
npx vercel dev                            # local preview of the API functions
npm run db:push                           # supabase db push (schema session)
npm run db:types                          # generate types into types/database.ts (schema session)
```

Env vars are listed in `.env.example` (Google OAuth and Pub/Sub, Supabase service role, `JWT_SECRET`, `ENCRYPTION_KEY`, `FRONTEND_URL`). `.env` is gitignored. The local OAuth redirect URI must be exactly `http://localhost:3000/api/v1/auth/google/callback`.

## Architecture (from CONTRACT.md)

A Node/TypeScript/Express engine between a frontend and Gmail, with a Postgres copy of messages on Supabase.

- **Routes:** four core endpoints under `/api/v1` (OAuth callback, `GET /messages`, `POST /messages/send`, `POST /messages/:id/read`), each exposed as a Vercel API function entry point wrapping shared handlers. The Pub/Sub webhook `POST /webhook/gmail` is deliberately outside `/api/v1`.
- **Auth:** the OAuth callback issues a JWT (signed with `JWT_SECRET`) and redirects to `{FRONTEND_URL}/inbox#token=<jwt>`. Every other client endpoint requires `Authorization: Bearer <jwt>`. Google tokens never reach the browser, and the refresh token is stored encrypted server-side. A persistence listener saves refreshed tokens.
- **Webhook auth:** the push URL carries a shared secret (`/webhook/gmail?token=...`) compared to `GOOGLE_PUBSUB_VERIFICATION_TOKEN`. Never log that query string.
- **Three writers to one table:** the one-time initial sync (50 inbox messages at the end of the callback), Pub/Sub deltas (`users.history.list` from the stored `gmail_history_id`, with a full re-sync when that history ID is too old or missing) and the write-through of the user's own send and mark-as-read actions all upsert into `messages` on `(user_id, id)`. `GET /messages` reads only from Postgres, with a cursor, and never calls Gmail.
- **Errors:** JSON endpoints use `{ error: { code, message } }` with the typed codes in CONTRACT.md section 7. The OAuth callback reports failures as redirects to `{FRONTEND_URL}/login?error=<code>`, never JSON.
- **Data access:** behind a repository interface using `supabase-js` and generated types. Gmail sits behind a provider abstraction (build unit 1). The suite mocks the Gmail client but runs against a live Supabase instance.
- **Mapping:** DB columns are snake_case, API fields are camelCase. Each stored field's Gmail source is in CONTRACT.md section 8.

## Two-session architecture

- **Server logic session:** works on the `main` branch and owns the source and the API (`src/`, `api/`).
- **Schema session:** works on the `schema` branch and owns the migrations and types folders.

**Sequencing rule:** the schema session cannot be merged until the server logic tests pass. Session 1 builds units 1 to 7 against a dev Supabase instance with the migration applied as an unmerged draft. Session 2 reviews and merges the schema, regenerates types, reruns the suite and does the manual end-to-end check. Do not reorder.

## Never do

- Never use `any` as a TypeScript type.
- Never poll the Gmail API for new messages. Use Pub/Sub push webhooks.
- Never store OAuth tokens in plain text.
- Never make Gmail API calls without the Google OAuth 2 client, which handles token refresh automatically.
- Never write to the `src/db` folder from the schema session.
- Never merge the schema session before `npm test` exits zero.
- Never hardcode credentials.

## Coding conventions

- All errors use the error envelope shape defined in CONTRACT.md.
- All list endpoints use cursor-based pagination.
- All client endpoints sit under the `/api/v1` base path.
- All endpoints except the OAuth callback use JWT bearer token authentication.
- The Pub/Sub webhook lives at `/webhook/gmail`, not under `/api/v1`.

## Open decisions

- **Watch renewal scheduler:** renewal is now in scope (CONTRACT.md 4.6, daily, `GET /api/cron/renew-watch`, authenticated with `CRON_SECRET`, built in `src/cron` and `api/cron` in unit 4). Which scheduler triggers it (Vercel cron or Schedules) is still open, and `CRON_SECRET` still needs adding to `.env.example`.
- **Non-Gmail providers:** the scaffold has `src/providers/imap`, but the contract covers Gmail only.
- **Local webhook testing:** Pub/Sub cannot reach `localhost`, so unit 4 needs a tunnel or a simulated push.
- **Public webhook path:** the function lives at `api/webhook/gmail.ts` and `vercel.json` rewrites `/webhook/gmail` to it.

## Row types and generated types

The schema session owns `supabase/migrations/` and the top-level `types/` folder, where `npm run db:types` writes `types/database.ts`. Until the schema merges, `main` uses row types hand-written in `src/types` from CONTRACT.md section 8. The schema session regenerates `types/database.ts`, checks it against the hand-written types, and reports any mismatch to the server logic session instead of editing `src/`.
