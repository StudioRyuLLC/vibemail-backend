# VibeMail — Backend

**AI-assisted, event-driven email application backend**

A TypeScript backend integrating Gmail with Supabase and serverless APIs. Developed by Rudy Rogers, Studio-Ryu, LLC, during Module 4 of the Zero To Mastery Claude Code Bootcamp.

## Project status

The core backend is deployed and production-tested. At the December 13, 2026 verification milestone, all 338 automated tests passed, including live Supabase integration tests. Incoming mail synchronization, recovery of missed messages, message retrieval and outgoing delivery were verified in production. Frontend development is the next phase.

## 🎬 Project Demonstration

![VibeMail Backend](assets/sr_vibemail_backend_yt_thmb.png)

Video demonstration coming soon!

## Technology stack

| Technology | Responsibility |
| --- | --- |
| Node.js / TypeScript | Backend runtime and typed application logic |
| Gmail API / Google OAuth 2.0 | Mail operations and authorization |
| Google Cloud Pub/Sub | Event-driven mailbox notifications |
| Supabase / PostgreSQL | Persistent users, messages and synchronization state |
| Zod | Runtime input validation |
| JWT / AES-256-GCM | Application authentication and encrypted OAuth token storage |
| Vercel | Serverless API hosting and scheduled watch renewal |
| Jest / Postman | Automated integration tests and manual API verification |
| Claude Code / VS Code / GitHub | AI-assisted implementation and source control |

## Architecture

```mermaid
flowchart LR
    G[Gmail] --> P[Google Pub/Sub]
    P --> W[Vercel webhook]
    W --> S[History synchronization]
    S -->|Fetch changes| G
    S --> D[(Supabase PostgreSQL)]
    A[REST API] --> D
    A -->|Send or mark read| G
    C[API client] --> A
    O[Google OAuth] --> A
```

The initial synchronization imports up to 50 messages. Subsequent notifications trigger history-based synchronization using a persisted cursor. API reads use stored messages; send and mark-read operations update Gmail and persist refreshed message data. A scheduled endpoint renews Gmail watches.

## Core endpoints

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/v1/auth/google` | Begin OAuth login |
| GET | `/api/v1/auth/google/callback` | Complete OAuth and issue application JWT |
| GET | `/api/v1/messages` | Retrieve paginated stored messages |
| POST | `/api/v1/messages/send` | Send a message |
| POST | `/api/v1/messages/:id/read` | Mark a message as read |
| POST | `/webhook/gmail` | Receive verified Pub/Sub notifications |
| GET | `/api/cron/renew-watch` | Renew Gmail notification watches |

Protected message endpoints require a bearer JWT. The webhook uses a separate verification token; the cron endpoint uses its own bearer secret. See `CONTRACT.md` for request and response details.

## Development setup

```bash
git clone https://github.com/StudioRyuLLC/vibemail-backend.git
cd vibemail-backend
npm ci
```

Copy `.env.example` to `.env` and configure your own Google OAuth credentials, Pub/Sub topic and verification token, Supabase URL and service-role key, JWT secret, encryption key, frontend URL and cron secret. Never commit actual credentials. The encryption key must be a Base64-encoded 32-byte value.

Configure Google OAuth redirect URIs, approved test users where required, Gmail API access, and a wrapped Pub/Sub push subscription. Grant the Gmail notification service account permission to publish to the topic.

Apply the migrations to a dedicated development Supabase project, confirming the target before running any database changes. Supabase CLI flags vary by version; use the remote/linked options supported by your installed CLI.

```bash
npm run build
npm test
npx vercel dev
```

Live integration tests require a configured development database and can write temporary test records. Do not point them at a database containing important user data.

## Engineering highlights

- Reconciled database migrations and service-role permissions with the API contract.
- Resolved an asynchronous token persistence race by serializing writes.
- Reproduced production webhook failures caused by Vercel's pre-parsed request bodies and numeric Gmail history IDs.
- Added 39 regression tests covering the production compatibility fixes, request size limits, message sending and sanitized diagnostics.
- Verified a new message persisted in approximately 16.6 seconds during one production test, with earlier missed messages recovered. This is an observation, not a latency guarantee.

## Security and scope

OAuth tokens are encrypted at rest, application JWTs protect user endpoints, and database access is scoped through repository logic and row-level security policies. This is a learning and portfolio project, not a certified production email service. Remaining work includes reviewing upstream error logging, verifying automatic scheduled execution, and checking GitHub-triggered deployments. Additional message actions, drafts, search, attachments and the frontend are outside the current core backend milestone.

## Project references

- `CONTRACT.md` — API and data requirements
- `build_sequence.md` — implementation plan
- `CLAUDE.md` — agent guidance
- `supabase/migrations/` — versioned database changes
- `docs/` — API documentation and Postman resources
- `tests/` — automated verification

## Credits

- Rudy Rogers — Studio-Ryu, LLC
- Zero To Mastery — Claude Code Bootcamp
- [Module 4 reference guide](https://github.com/JacintoDesign/claude-code-bootcamp-reference/blob/main/Module_4_reference.md)
- [Studio-Ryu](https://www.studioryu.com)
