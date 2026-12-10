# Vibemail Engine Build Sequence

Atomic build units, in order. Each unit is verified as described before the next one starts.

1. **Provider abstraction interface.** Verified when TypeScript compiles clean and the interface defines all required methods.
2. **Gmail OAuth layer with token persistence listener.** Verified when the OAuth flow completes, tokens are stored in Supabase, and refresh works without a token mismatch.
3. **Sync and read layer.** Verified when the initial sync fetches 50 messages and the message objects match the data model in CONTRACT.md exactly.
4. **Pub/Sub webhook receiver.** Verified when the webhook receives a notification and fetches the correct delta via history ID.
5. **Send layer.** Verified when a message sends successfully via the Gmail API on behalf of an authenticated user.
6. **Vercel API function entry points.** Verified when all 4 endpoints, served under `/api/v1`, respond correctly in local preview.
7. **Integration tests.** Verified when the full test suite passes with no skipped tests against a live Supabase instance.
