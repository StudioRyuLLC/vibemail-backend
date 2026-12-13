# Vibemail Engine Contract

The contract between the Vibemail engine (backend) and its frontend. It defines when the project is done, what the four core endpoints accept and return, what a stored message looks like, and the order the build must follow. The build order is in [build_sequence.md](build_sequence.md) and the working rules are in [CLAUDE.md](CLAUDE.md). Where documents conflict, CLAUDE.md takes precedence.

## 1. Scope and stack

The frontend calls the engine. The engine talks to Gmail and keeps its own copy of messages in Postgres. The copy is seeded once by an initial sync and kept current by Google Cloud Pub/Sub push notifications. The engine never polls Gmail for new messages (section 5).

| Area | Decision |
|---|---|
| Runtime and language | Node.js 24, TypeScript (strict, never `any`), Express |
| Hosting shape | Vercel API functions as entry points, run in local preview (`vercel dev`) |
| Mail provider | Gmail, behind a provider abstraction interface |
| Push notifications | Gmail `users.watch` to Google Cloud Pub/Sub, delivered to the webhook receiver |
| Database | PostgreSQL, hosted on Supabase |
| Data access | `supabase-js` query builder with generated types |
| Migrations | Supabase CLI SQL files in `supabase/migrations/` |
| Gmail access | `googleapis`, always through its OAuth 2 client so token refresh is automatic |
| Validation | Zod (builder's call) |
| Tests | Jest, ts-jest and Supertest; Gmail client mocked; run against a live Supabase instance |
| Frontend auth | JWT bearer token, issued by the OAuth callback |
| Webhook auth | Shared verification token (section 4.5) |

Out of scope: attachments, drafts, scheduled send, mark as unread, search, and production deployment (local preview is the bar). Renewing the Gmail watch is in scope (section 4.6), because Gmail stops push notifications if `users.watch` is not called at least every 7 days and the engine never polls. A "begin login" route (`GET /api/v1/auth/google`) exists in the build but has no contract here.

## 2. Conventions

- **Base path:** all four core endpoints live under `/api/v1`. The local OAuth redirect URI is `http://localhost:3000/api/v1/auth/google/callback`, and it must be registered exactly so in the Google OAuth client. The Pub/Sub webhook (4.5) is `/webhook/gmail`, outside the base path.
- **Authentication:** every endpoint except the OAuth callback and the Pub/Sub webhook requires `Authorization: Bearer <jwt>`. The JWT is signed with `JWT_SECRET` (HS256), carries the user id as `sub` and an `exp` claim, and is issued by the OAuth callback. The token lifetime is 24 hours with no refresh endpoint; an expired token returns `UNAUTHENTICATED` and the frontend sends the user back through OAuth. Google tokens never reach the browser. The Google refresh token is stored server-side, encrypted at rest, and persisted whenever Google issues a new one.
- **Gmail calls:** every Gmail API call goes through the `googleapis` OAuth 2 client, which refreshes access tokens automatically from the stored refresh token (`setCredentials({ refresh_token })`). A token persistence listener on the client's `tokens` event encrypts (AES-256-GCM, key from `ENCRYPTION_KEY`, 32 random bytes base64) and writes the access token, its expiry and any `refresh_token` it carries to the `users` row immediately. Google issues a refresh token only on first consent, so later events usually carry just an access token. If a login returns no refresh token, the callback keeps the stored one. The callback upserts the user on conflict `google_id`.
- **OAuth consent request:** the begin-login route builds the authorization URL with `access_type: "offline"` and `prompt: "consent"` (so a refresh token is issued) and a `state` value. Scopes: `gmail.modify` (read, label changes and send) plus `openid` and `email` to identify the user. Confirm the scope set against the Gmail REST scope reference before unit 2.
- **Dead refresh tokens:** an `invalid_grant` response from Google is mapped to `GMAIL_REAUTH_REQUIRED`. Causes include revoked access, six months unused, a password change, too many live tokens, and a Google project in "Testing" status with an external consent screen, where refresh tokens expire after 7 days. Use "In production" status or a test account re-consented weekly for the manual end-to-end check.
- **Credentials:** no credential is hardcoded. Secrets come from the environment (`.env.example` lists them).
- **Format:** all JSON endpoints use `application/json`. Field names in JSON are camelCase. Database columns are snake_case (section 8).
- **Error envelope** (JSON endpoints):

```json
{ "error": { "code": "MESSAGE_NOT_FOUND", "message": "Human-readable text" } }
```

- **Shared error codes:**

| Code | Status | Meaning | Applies to |
|---|---|---|---|
| `UNAUTHENTICATED` | 401 | Bearer token missing, malformed, badly signed or expired | all JSON endpoints |
| `INTERNAL_ERROR` | 500 | Unexpected failure | all JSON endpoints |
| `GMAIL_REAUTH_REQUIRED` | 401 | Google refresh token revoked or expired; the user must log in again | endpoints that call Gmail (send, mark read) |
| `GMAIL_RATE_LIMITED` | 429 | Gmail quota hit; body adds `error.retryAfterSeconds: number` | endpoints that call Gmail |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail returned 5xx or the network failed | endpoints that call Gmail |

## 3. Message object

Every endpoint that returns a message uses this shape.

```ts
type Message = {
  id: string;                 // Gmail message id
  threadId: string;
  historyId: string;
  internalDate: string;       // ISO 8601 UTC
  subject: string;            // "" if absent
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];              // populated only for messages the user sent
  rfcMessageId: string | null;
  inReplyTo: string | null;
  snippet: string;
  bodyText: string | null;
  bodyHtml: string | null;
  labelIds: string[];
  isRead: boolean;
  sizeEstimate: number;
  syncedAt: string;           // ISO 8601 UTC
};
```

## 4. Endpoint contracts

The four core endpoints are 4.1 to 4.4. Each is a Vercel API function entry point (build unit 6). Section 4.5 is the webhook receiver and 4.6 the watch renewal job; neither is one of the four, and each has its own entry point.

**Begin login: `GET /api/v1/auth/google`** (`api/v1/auth/google/index.ts`). Exempt from bearer authentication. Answers `302` to Google's consent page with the state cookie set. Any other method gets `405` `METHOD_NOT_ALLOWED`; a missing or invalid server setting gets `500` `CONFIG_ERROR` (error envelope, the variable name is logged but not returned).

### 4.1 OAuth callback: `GET /api/v1/auth/google/callback`

Exempt from bearer authentication. Browser navigation, not a fetch call, so results are redirects.

**Request (query):** `code: string`, `state: string` (required). Google sends `error=access_denied` instead when the user declines.

**Behaviour:** verify `state` against the value stored when login began (the begin-login route sets it in a short-lived `HttpOnly`, `SameSite=Lax` cookie, 10 minutes, scoped to `/api/v1/auth/google`, because serverless functions have no shared memory; the callback compares in constant time and clears it), exchange `code` for tokens, upsert the user, store the encrypted refresh token, issue the JWT (section 2), register the Gmail watch (`users.watch` on `GOOGLE_PUBSUB_TOPIC` with `labelIds: ["INBOX"]`, storing the returned `expiration`), and run the initial sync (section 5).

**Success:** `302` to `{FRONTEND_URL}/inbox#token=<jwt>`, with `Cache-Control: no-store`. The token travels in the URL fragment so it is never sent to a server or written to a server log. The frontend reads and stores it.

**Failure:** `302` to `{FRONTEND_URL}/login?error=<code>`, with no token issued.

| `error` code | Cause |
|---|---|
| `access_denied` | User declined consent, or Google returned `error=access_denied` |
| `invalid_state` | `state` missing, mismatched or expired |
| `token_exchange_failed` | Google rejected the code, or the exchange request failed |

### 4.2 Message list: `GET /api/v1/messages`

Reads from Postgres only. It makes no Gmail call.

**Request (query):**

| Param | Type | Default | Rules |
|---|---|---|---|
| `label` | string | `INBOX` | Any Gmail label ID, non-empty; matches messages whose `labelIds` contain it |
| `limit` | integer | `25` | 1 to 100 |
| `cursor` | string | none | Opaque cursor from a previous `nextCursor` |

**Behaviour:** return stored messages for the authenticated user whose `label_ids` contain `label`, ordered by `internal_date` descending then `id` descending (newest first). The cursor encodes the `(internal_date, id)` of the last row returned, and the next page starts strictly after it.

**Response `200`:**

```ts
{ messages: Message[]; nextCursor: string | null }
```

`nextCursor` is `null` on the last page.

**Typed errors:** `VALIDATION_FAILED` (400: bad `limit`, empty `label`, malformed `cursor`), `UNAUTHENTICATED`, `INTERNAL_ERROR`.

### 4.3 Send message: `POST /api/v1/messages/send`

**Request body:**

```ts
{
  to: string[];            // at least 1, each a valid email address
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;            // non-empty
  bodyFormat?: "text" | "html";   // default "text"
  threadId?: string;       // keep the reply in a Gmail conversation
  inReplyTo?: string;      // RFC Message-ID of the message being replied to
}
```

**Behaviour:** build an RFC 2822 message (with `In-Reply-To` and `References` when `inReplyTo` is given), base64url-encode it, and call `users.messages.send` with `raw` and `threadId`. Gmail threads a reply only if the `Subject` matches the original thread and the `References` and `In-Reply-To` headers follow RFC 2822, so when `threadId` is given the caller's `subject` must match the thread's subject (typically `Re: ` plus the original). Fetch the sent message with `users.messages.get` (`format=full`), upsert it, and return it. This is the result of the user's own action, not a poll.

**Response `201`:** `Message` (the stored message).

**Typed errors:**

| Code | Status | Cause |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Empty `to`, malformed address, empty `body` or bad `bodyFormat` |
| `SEND_REJECTED` | 422 | Gmail refused the message (invalid recipient, blocked content, bad `threadId`) |

Plus the shared errors in section 2 (`UNAUTHENTICATED`, `INTERNAL_ERROR`, `GMAIL_REAUTH_REQUIRED`, `GMAIL_RATE_LIMITED`, `GMAIL_UPSTREAM_ERROR`).

### 4.4 Mark as read: `POST /api/v1/messages/:id/read`

**Request:** `:id` is the Gmail message id. No body.

**Behaviour:** call `users.messages.modify` with `removeLabelIds: ["UNREAD"]`, then upsert the refreshed message. Idempotent: marking an already-read message succeeds. The message does not need to be in the stored copy first. This is the result of the user's own action, not a poll.

**Response `200`:** `Message` (with `isRead: true`).

**Typed errors:** `MESSAGE_NOT_FOUND` (404: Gmail has no such message for this user) plus the shared errors in section 2 (`UNAUTHENTICATED`, `INTERNAL_ERROR`, `GMAIL_REAUTH_REQUIRED`, `GMAIL_RATE_LIMITED`, `GMAIL_UPSTREAM_ERROR`).

### 4.5 Pub/Sub webhook receiver: `POST /webhook/gmail`

Called by Google Cloud Pub/Sub, not by the frontend. It uses no bearer token. Its failures use the error envelope, with only the statuses below. The public path is `/webhook/gmail`; the function file is `api/webhook/gmail.ts`, and `vercel.json` rewrites `/webhook/gmail` to it.

**Verification:** the Pub/Sub push subscription's endpoint URL carries a shared secret, `/webhook/gmail?token=<secret>`. The engine compares `token` to `GOOGLE_PUBSUB_VERIFICATION_TOKEN` in constant time. The token is never logged; request logs redact the query string.

**Request body (Pub/Sub push):** `{ message: { data: string, messageId: string, publishTime: string }, subscription: string }`. `data` is base64url of `{ "emailAddress": string, "historyId": string | number }`; a numeric `historyId` is accepted as a whole number and read without loss of precision. The engine only validates this value: the ID it stores comes from `history.list` (below). An undecodable notification is logged by failure category only, never with its content.

**Behaviour:** find the user by `emailAddress`. Call `users.history.list` with `startHistoryId` set to the user's stored `gmail_history_id`. For each history record, fetch and upsert added messages, apply label changes (so read state stays correct), and delete rows for removed messages. Then store the `historyId` returned by the last `history.list` page. Recovery: if Gmail reports the start history ID as too old (404), or the user has no stored `gmail_history_id` (the initial sync failed), re-run the initial sync.

**Response:** `204` once the delta is applied, including when the user is unknown or the delta is empty, so Pub/Sub does not retry. `401` (`UNAUTHENTICATED` envelope) if `token` is missing or wrong. `500` (`INTERNAL_ERROR` envelope) on a processing failure, so Pub/Sub retries. A notification that cannot be decoded, or one for a user who must log in again, is acknowledged with `204` because a retry cannot succeed.

### 4.6 Watch renewal job: `GET /api/cron/renew-watch`

Called by the platform scheduler (Vercel cron or Schedules), not by the frontend, and outside `/api/v1`. Entry point in `api/cron`, logic in `src/cron`.

**Verification:** `Authorization: Bearer <CRON_SECRET>`, compared in constant time. `401` (`UNAUTHENTICATED` envelope) otherwise. `CRON_SECRET` is in `.env.example`.

**Behaviour:** runs once a day (Google recommends daily; the hard limit is 7 days). For every user, call `users.watch` with `GOOGLE_PUBSUB_TOPIC` and `labelIds: ["INBOX"]` and store the returned `expiration`. A user whose refresh token is dead (`invalid_grant`) is skipped and marked as needing re-login; one user's failure never stops the rest. The job does not change `gmail_history_id`.

**Response:** `200` with `{ renewed: number, failed: number }`.

## 5. Sync model

The engine never polls the Gmail API for new messages. New and changed mail arrives through Pub/Sub push notifications. Three things write to the stored copy, all through the same upsert on `(user_id, id)`:

1. **Initial sync (onboarding):** at the end of the OAuth callback, the engine records the user's current history ID (`users.getProfile`), then fetches the 50 most recent inbox messages once and stores them. This is a single onboarding import, not polling. A failure here does not block login; the webhook recovery rule in 4.5 retries it.
2. **Pub/Sub deltas:** the webhook receiver (4.5) applies changes since the stored `gmail_history_id`, including recovery when that history ID is too old or missing.
3. **User-triggered write-through:** send and mark-as-read call Gmail for the user's own action and upsert the result. Their later Pub/Sub notifications are idempotent.

List reads only from this copy, so it returns the messages stored by these three paths.

## 6. Acceptance criteria

The project is complete when all of these are true:

1. All four endpoints return the request and response shapes in this contract, verified by contract tests.
2. Every typed error code in sections 2 and 4 is triggered by at least one test, and every endpoint except the OAuth callback and the webhook returns `UNAUTHENTICATED` for a missing, malformed, badly signed or expired bearer token.
3. `npm test` runs the full Jest suite and exits with code 0, with no skipped tests, against a live Supabase instance. `tsc` runs strict with no errors, no `any` type appears in the code, and lint is clean.
4. The migration applies cleanly to an empty Postgres database, and the generated Supabase types match the data model in section 8.
5. The initial sync stores 50 messages, and every stored message matches the data model in section 8 exactly.
6. The webhook receiver, given a notification with the correct token, fetches the correct delta via the stored history ID and updates the stored copy; it returns `401` for a missing or wrong token; and it re-runs the initial sync when the history ID is too old or missing.
7. The OAuth flow completes, a JWT is issued to the frontend, tokens are stored encrypted in Supabase, and a refresh works without a token mismatch.
8. A manual end-to-end run against a real Google test account works: log in through OAuth, list messages, send an email, mark one as read. The stored row matches Gmail each time.
9. All four endpoints respond correctly in Vercel local preview, under `/api/v1`, with the webhook at `/webhook/gmail`.
10. No Google token appears in any response, log line or JWT payload. The refresh token is encrypted at rest. No credential is hardcoded, and the webhook token never appears in a log.
11. The engine starts from a documented `.env.example` and a README run section.
12. No code path polls Gmail for new messages.
13. The renewal job (4.6) calls `users.watch` for every user, stores the new `expiration`, returns `401` without the correct `CRON_SECRET`, and skips a user with a dead refresh token without failing the others.

## 7. Error reference

| Code | Status | Endpoints |
|---|---|---|
| `UNAUTHENTICATED` | 401 | list, send, mark read |
| `VALIDATION_FAILED` | 400 | list, send |
| `MESSAGE_NOT_FOUND` | 404 | mark read |
| `SEND_REJECTED` | 422 | send |
| `GMAIL_REAUTH_REQUIRED` | 401 | send, mark read |
| `GMAIL_RATE_LIMITED` | 429 | send, mark read |
| `GMAIL_UPSTREAM_ERROR` | 502 | send, mark read |
| `METHOD_NOT_ALLOWED` | 405 | every JSON endpoint, webhook and renewal job (wrong HTTP method; adds an `Allow` header) |
| `INTERNAL_ERROR` | 500 | list, send, mark read, webhook |
| `CONFIG_ERROR` | 500 | begin login |
| `access_denied`, `invalid_state`, `token_exchange_failed` | redirect query | OAuth callback |
| `204` success, `UNAUTHENTICATED` 401, `INTERNAL_ERROR` 500 | status plus envelope on errors | Pub/Sub webhook |
| `200` success, `UNAUTHENTICATED` 401 | status plus envelope on errors | Watch renewal job |

## 8. Data model: stored message

Table `messages`, primary key `(user_id, id)`. Gmail source refers to the `users.messages.get` response with `format=full`.

| Column | Type | Gmail source | API field |
|---|---|---|---|
| `id` | text | `id` | `id` |
| `user_id` | uuid, FK to users | engine (JWT `sub`) | none |
| `thread_id` | text | `threadId` | `threadId` |
| `history_id` | text | `historyId` | `historyId` |
| `internal_date` | timestamptz | `internalDate` (epoch ms) | `internalDate` |
| `subject` | text | `payload.headers[Subject]` | `subject` |
| `from_address` | text | `payload.headers[From]` | `from` |
| `to_addresses` | text[] | `payload.headers[To]` | `to` |
| `cc_addresses` | text[] | `payload.headers[Cc]` | `cc` |
| `bcc_addresses` | text[] | `payload.headers[Bcc]` (sent mail only) | `bcc` |
| `rfc_message_id` | text, nullable | `payload.headers[Message-ID]` | `rfcMessageId` |
| `in_reply_to` | text, nullable | `payload.headers[In-Reply-To]` | `inReplyTo` |
| `snippet` | text | `snippet` | `snippet` |
| `body_text` | text, nullable | decoded `text/plain` part of `payload` | `bodyText` |
| `body_html` | text, nullable | decoded `text/html` part of `payload` | `bodyHtml` |
| `label_ids` | text[] | `labelIds` | `labelIds` |
| `is_read` | boolean | derived: `UNREAD` not in `labelIds` | `isRead` |
| `size_estimate` | integer | `sizeEstimate` | `sizeEstimate` |
| `synced_at` | timestamptz | engine (time of last upsert) | `syncedAt` |

**User-level fields** (table `users`, outside the message object): `gmail_history_id` (text, the latest history ID applied, set from `users.getProfile` during the initial sync and then from each Pub/Sub notification) `google_id` (text, unique, the Google `sub`), `email`, the encrypted access token, its expiry (`token_expires_at`) and the encrypted refresh token (`access_token_encrypted`, `refresh_token_encrypted`), `gmail_watch_expiration` (timestamptz, from the `users.watch` response, set at login and by each renewal) and `needs_reauth` (boolean, set when the refresh token is dead, cleared at login). All come from the engine and Google's responses, not from a message.

## 9. Sequencing rule: 2-session build

The build units are in [build_sequence.md](build_sequence.md): provider interface, OAuth layer, sync and read layer, Pub/Sub webhook, send layer, Vercel entry points, integration tests. Each unit is verified before the next starts.

**Ownership:**
- **Server logic session:** works on the `main` branch and owns the source and the API (`src/`, `api/`), including the repository code in `src/db`.
- **Schema session:** works on the `schema` branch and owns the migrations and types folders: `supabase/migrations/` and the top-level `types/` folder (generated into `types/database.ts` by `npm run db:types`). It never writes to `src/db`.

**Gate:** the schema session cannot be merged until the server logic tests pass and `npm test` exits with code 0. The schema migration is not reviewed or merged until the server logic has shipped.

**Session 1: server logic (units 1 to 7), on `main`.**
- Build the units in order. Data access goes through a repository interface.
- Row types are hand-written in `src/types` from the data model in section 8, so `main` compiles in strict mode before any generated types exist. The generated Supabase types belong to the schema session.
- Units 2, 3 and 7 need a live database, so the draft migration from the `schema` branch is applied to a development Supabase instance. It stays an unmerged draft: not reviewed and not merged.
- Done when the server logic is merged ("ships") and the full suite passes against that live instance with no skipped tests (criteria 1 to 3, 5 to 7 and 9 to 13).

**Session 2: schema, on `schema`.**
- Starts only after Session 1 is done.
- Review the draft migration against section 8 and merge it.
- Apply it to an empty database, regenerate the Supabase types, check that they are compatible with the hand-written row types in `src/types`, and rerun the full suite. Any mismatch is reported to the server logic session rather than fixed from the schema session.
- Run the manual end-to-end check against a real Google account (criteria 4 and 8).

Neither session reorders this. If the schema must change after review, it goes through Session 2 again.

## 10. Defaults chosen without confirmation

Correct any of these before the build starts:

- **JWT delivery and lifetime:** the callback hands the JWT to the frontend in the URL fragment (confirmed). The 24-hour lifetime, HS256 signing with `JWT_SECRET`, the `sub` claim and the absence of a refresh endpoint are my defaults.
- **Webhook verification:** a shared token in the push URL query, compared to `GOOGLE_PUBSUB_VERIFICATION_TOKEN` (confirmed).
- **List reads Postgres only,** so `pageToken` and `nextPageToken` became `cursor` and `nextCursor`, ordered by `(internal_date, id)` descending. The cursor encoding is the builder's call.
- **Gmail error codes on list:** list makes no Gmail call, so `GMAIL_REAUTH_REQUIRED`, `GMAIL_RATE_LIMITED` and `GMAIL_UPSTREAM_ERROR` no longer apply to it.
- **Recovery for a failed initial sync:** the next webhook for a user with no stored `gmail_history_id` re-runs the initial sync.
- **Initial sync order:** the history ID is recorded before the 50 messages are fetched, so no change between the two is missed.
- **Row types:** hand-written in `src/types` during Session 1 (confirmed), then checked against the generated types in Session 2.
- **Callback failures beyond the three codes:** an unexpected failure (for example a database error) redirects with `token_exchange_failed`, since the callback never returns JSON. A failed watch registration does not block login; the renewal job retries it.
- **Begin-login route:** `/api/v1/auth/google`, beside the callback.
- **Redirect destinations:** `{FRONTEND_URL}/inbox#token=<jwt>` and `{FRONTEND_URL}/login?error=<code>`.
- **Validation:** `limit` range 1 to 100 and `bodyFormat` default `"text"` were confirmed. The `body` non-empty rule and email-address format checks were my additions.
- **`GMAIL_RATE_LIMITED`** carries `retryAfterSeconds`.
- **Watch renewal (new, from the docs check):** moved into scope as section 4.6, daily, with `CRON_SECRET` auth, `GOOGLE_PUBSUB_TOPIC` reused, and the watch limited to the `INBOX` label. The scheduler choice (Vercel cron or Schedules) is the builder's call.
- **OAuth consent:** `access_type: "offline"`, `prompt: "consent"`, and the `gmail.modify` scope are my defaults, to be confirmed against the REST scope reference in unit 2.
- **Libraries:** `googleapis`, Zod, and Jest with ts-jest and Supertest (already installed).
- **Vercel entry points** wrap the shared Express handlers, one per core endpoint plus one for the webhook, and "Vercel local preview" means `vercel dev`.
- **Tests:** the in-memory fake repository was dropped, so Session 1 tests run against a development Supabase instance with the draft migration applied. The Gmail client stays mocked; real Gmail is exercised only in the manual end-to-end check.
