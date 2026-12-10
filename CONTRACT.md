# Vibemail Engine Contract

The contract between the Vibemail engine (backend) and its frontend. It defines when the project is done, what the four core endpoints accept and return, what a stored message looks like, and the order the build must follow. The build order is in [build_sequence.md](build_sequence.md); this contract is written to match it.

## 1. Scope and stack

The frontend calls the engine. The engine talks to Gmail and keeps its own copy of messages in Postgres. The copy is seeded by an initial sync, kept current by Gmail Pub/Sub notifications, and refreshed on demand by the endpoints (section 5).

| Area | Decision |
|---|---|
| Runtime and language | Node.js, TypeScript (strict), Express |
| Hosting shape | Vercel API functions as entry points, run in local preview (`vercel dev`) |
| Mail provider | Gmail, behind a provider abstraction interface |
| Push notifications | Gmail `users.watch` to Google Cloud Pub/Sub, delivered to a webhook receiver |
| Database | PostgreSQL, hosted on Supabase |
| Data access | `supabase-js` query builder with generated types |
| Migrations | Supabase CLI SQL files in `supabase/migrations/` |
| Gmail access | `googleapis` (builder's call) |
| Validation | Zod (builder's call) |
| Tests | Vitest, Gmail client mocked, run against a live Supabase instance |
| Frontend auth | httpOnly session cookie set by the OAuth callback |

Out of scope: attachments, drafts, scheduled send, mark as unread, search, production deployment (local preview is the bar), and renewing the Gmail watch after it expires. A "begin login" route (`GET /api/v1/auth/google`) exists in the build but has no contract here.

## 2. Conventions

- **Base path:** all four core endpoints live under `/api/v1`. The local OAuth redirect URI is `http://localhost:3000/api/v1/auth/google/callback`, and it must be registered exactly so in the Google OAuth client. The Pub/Sub webhook (4.5) is not under this base path.
- **Session cookie:** `vibemail_session`, `HttpOnly`, `SameSite=Lax`, `Secure` outside local development. The frontend sends it with `credentials: "include"`. Google tokens never reach the browser. The refresh token is stored server-side, encrypted at rest, and persisted whenever Google issues a new one.
- **Format:** all JSON endpoints use `application/json`. Field names in JSON are camelCase. Database columns are snake_case (section 8).
- **Error envelope** (JSON endpoints):

```json
{ "error": { "code": "MESSAGE_NOT_FOUND", "message": "Human-readable text" } }
```

- **Shared error codes:** these can occur on every JSON endpoint (section 7).

| Code | Status | Meaning |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Session cookie missing, invalid or expired |
| `GMAIL_REAUTH_REQUIRED` | 401 | Google refresh token revoked or expired; the user must log in again |
| `GMAIL_RATE_LIMITED` | 429 | Gmail quota hit; body adds `error.retryAfterSeconds: number` |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail returned 5xx or the network failed |
| `INTERNAL_ERROR` | 500 | Unexpected failure |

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

The four core endpoints are 4.1 to 4.4. Each is a Vercel API function entry point (build unit 6). Section 4.5 is the webhook receiver, which is not one of the four.

### 4.1 OAuth callback: `GET /api/v1/auth/google/callback`

Browser navigation, not a fetch call, so results are redirects.

**Request (query):** `code: string`, `state: string` (required). Google sends `error=access_denied` instead when the user declines.

**Behaviour:** verify `state` against the value stored when login began, exchange `code` for tokens, upsert the user, store the encrypted refresh token (a token persistence listener saves any refreshed token later), set the session cookie, register the Gmail watch, and run the initial sync (section 5).

**Success:** `302` to `{FRONTEND_URL}/inbox` with `Set-Cookie: vibemail_session=...`.

**Failure:** `302` to `{FRONTEND_URL}/login?error=<code>`, with no session cookie set.

| `error` code | Cause |
|---|---|
| `access_denied` | User declined consent, or Google returned `error=access_denied` |
| `invalid_state` | `state` missing, mismatched or expired |
| `token_exchange_failed` | Google rejected the code, or the exchange request failed |

### 4.2 Message list: `GET /api/v1/messages`

**Request (query):**

| Param | Type | Default | Rules |
|---|---|---|---|
| `label` | string | `INBOX` | Any Gmail label ID, non-empty |
| `limit` | integer | `25` | 1 to 100 |
| `pageToken` | string | none | Gmail `nextPageToken`, passed through opaquely |

**Behaviour:** call Gmail `users.messages.list` with `labelIds=[label]`, `maxResults=limit` and `pageToken`. Fetch each message with `users.messages.get` (`format=full`), upsert into Postgres, and return the stored rows in Gmail's order (newest first).

**Response `200`:**

```ts
{ messages: Message[]; nextPageToken: string | null }
```

**Typed errors:** `VALIDATION_FAILED` (400: bad `limit`, empty `label`) plus the shared errors in section 2.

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

**Behaviour:** build an RFC 2822 message (with `In-Reply-To` and `References` when `inReplyTo` is given), base64url-encode it, and call `users.messages.send` with `raw` and `threadId`. Fetch the sent message with `users.messages.get` (`format=full`), upsert it, and return it.

**Response `201`:** `Message` (the stored message).

**Typed errors:**

| Code | Status | Cause |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Empty `to`, malformed address, empty `body` or bad `bodyFormat` |
| `SEND_REJECTED` | 422 | Gmail refused the message (invalid recipient, blocked content, bad `threadId`) |

Plus the shared errors in section 2.

### 4.4 Mark as read: `POST /api/v1/messages/:id/read`

**Request:** `:id` is the Gmail message id. No body.

**Behaviour:** call `users.messages.modify` with `removeLabelIds: ["UNREAD"]`, then upsert the refreshed message. Idempotent: marking an already-read message succeeds. The message does not need to be in the stored copy first.

**Response `200`:** `Message` (with `isRead: true`).

**Typed errors:** `MESSAGE_NOT_FOUND` (404: Gmail has no such message for this user) plus the shared errors in section 2.

### 4.5 Pub/Sub webhook receiver: `POST /webhooks/gmail`

Called by Google Cloud Pub/Sub, not by the frontend. It has no session cookie and no typed JSON errors.

**Request body (Pub/Sub push):** `{ message: { data: string, messageId: string }, subscription: string }`. `data` is base64 of `{ "emailAddress": string, "historyId": string }`.

**Behaviour:** find the user by `emailAddress`. Call `users.history.list` with `startHistoryId` set to the user's stored `gmail_history_id`. For each history record, fetch and upsert added messages, apply label changes (so read state stays correct), and delete rows for removed messages. Then store the new `historyId`. If Gmail reports the start history ID as too old (404), re-run the initial sync.

**Response:** `204` once the delta is applied, including when the user is unknown or the delta is empty, so Pub/Sub does not retry. `401` if the push is not authenticated as Pub/Sub. `500` on a processing failure, so Pub/Sub retries.

## 5. Sync model

Three things write to the stored copy, all through the same upsert on `(user_id, id)`:

1. **Initial sync:** after login, the engine fetches the 50 most recent inbox messages and stores them. A failure here does not block login; the user lands on the inbox and the list endpoint fills the copy.
2. **Pub/Sub deltas:** the webhook receiver (4.5) applies changes since the stored `gmail_history_id`.
3. **On-demand calls:** list, send and mark-as-read each call Gmail and upsert the result.

## 6. Acceptance criteria

The project is complete when all of these are true:

1. All four endpoints return the request and response shapes in this contract, verified by contract tests.
2. Every typed error code in sections 2 and 4 is triggered by at least one test.
3. The full Vitest suite passes with no skipped tests against a live Supabase instance, `tsc` runs strict with no errors, and lint is clean.
4. The migration applies cleanly to an empty Postgres database, and the generated Supabase types match the data model in section 8.
5. The initial sync stores 50 messages, and every stored message matches the data model in section 8 exactly.
6. The webhook receiver, given a notification, fetches the correct delta via the stored history ID and updates the stored copy.
7. The OAuth flow completes, tokens are stored in Supabase, and a refresh works without a token mismatch.
8. A manual end-to-end run against a real Google test account works: log in through OAuth, list messages, send an email, mark one as read. The stored row matches Gmail each time.
9. All four endpoints respond correctly in Vercel local preview.
10. No Google token appears in any response, log line or cookie value. The refresh token is encrypted at rest.
11. The engine starts from a documented `.env.example` and a README run section.

## 7. Error reference

| Code | Status | Endpoints |
|---|---|---|
| `UNAUTHENTICATED` | 401 | list, send, mark read |
| `GMAIL_REAUTH_REQUIRED` | 401 | list, send, mark read |
| `VALIDATION_FAILED` | 400 | list, send |
| `MESSAGE_NOT_FOUND` | 404 | mark read |
| `SEND_REJECTED` | 422 | send |
| `GMAIL_RATE_LIMITED` | 429 | list, send, mark read |
| `GMAIL_UPSTREAM_ERROR` | 502 | list, send, mark read |
| `INTERNAL_ERROR` | 500 | list, send, mark read |
| `access_denied`, `invalid_state`, `token_exchange_failed` | redirect query | OAuth callback |
| plain `204`, `401`, `500` statuses | status only | Pub/Sub webhook |

## 8. Data model: stored message

Table `messages`, primary key `(user_id, id)`. Gmail source refers to the `users.messages.get` response with `format=full`.

| Column | Type | Gmail source | API field |
|---|---|---|---|
| `id` | text | `id` | `id` |
| `user_id` | uuid, FK to users | engine (session user) | none |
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

**User-level fields** (table `users`, outside the message object): `gmail_history_id` (text, the latest history ID applied, from the Pub/Sub notification or `users.getProfile`) and the encrypted refresh token. Both come from the engine and Google's token response, not from a message.

## 9. Sequencing rule: 2-session build

The build units are in [build_sequence.md](build_sequence.md): provider interface, OAuth layer, sync and read layer, Pub/Sub webhook, send layer, Vercel entry points, integration tests. Each unit is verified before the next starts.

**Gate:** the schema migration is not reviewed or merged until the server logic has shipped and its tests pass.

**Session 1: server logic (units 1 to 7).**
- Build the units in order. Data access goes through a repository interface.
- Units 2, 3 and 7 need a live database, so the draft migration is applied to a development Supabase instance. It stays an unmerged draft: it is not reviewed and not merged to the main branch.
- Done when the server logic is merged ("ships") and the full suite passes against that live instance with no skipped tests (criteria 1 to 3 and 5 to 7, 9 to 11).

**Session 2: schema.**
- Starts only after Session 1 is done.
- Review the draft migration against section 8 and merge it.
- Apply it to an empty database, regenerate the Supabase types, and rerun the full suite.
- Run the manual end-to-end check against a real Google account (criteria 4 and 8).

Neither session reorders this. If the schema must change after review, it goes through Session 2 again.

## 10. Defaults chosen without confirmation

Correct any of these before the build starts:

- **Added when `/api/v1` was set as the base path:** the "begin login" route moved to `/api/v1/auth/google` to sit beside the callback. The webhook stays at `/webhooks/gmail`, unchanged, pending your word on whether it should move.
- Cookie attributes in section 2 (`SameSite=Lax`, `Secure` outside local).
- Destination `{FRONTEND_URL}/inbox` and login error URL `{FRONTEND_URL}/login?error=<code>`.
- Validation details: `limit` range 1 to 100 and `bodyFormat` default `"text"` were confirmed. The `body` non-empty rule and email-address format checks were my additions.
- `GMAIL_RATE_LIMITED` carries `retryAfterSeconds`.
- List returns stored rows in Gmail's order.
- Library picks: `googleapis`, Zod, Vitest.
- **Added when the contract was aligned to the build sequence:**
  - The initial sync runs at the end of the OAuth callback, takes the 50 most recent inbox messages, and does not block login if it fails.
  - On-demand sync stays in list, send and mark-as-read alongside the initial sync and webhook.
  - The Gmail watch is registered in the OAuth callback. Renewing it after it expires is out of scope.
  - The webhook route is `POST /webhooks/gmail`, answers `204` for unknown users, and falls back to a full initial sync when the history ID is too old.
  - Webhook delta handling deletes rows for removed messages.
  - Vercel entry points wrap the shared Express handlers, one per core endpoint, and "Vercel local preview" means `vercel dev`.
  - The in-memory fake repository was dropped. Session 1 tests run against a development Supabase instance with the draft migration applied.
  - The Gmail client stays mocked in the suite. Real Gmail is exercised only in the manual end-to-end check.
