---
description: Verify the current build unit with a type check, the test suite and a scope check. Report only, never fix.
argument-hint: <unit number 1-7>
allowed-tools: Bash(npx tsc --noEmit), Bash(npm test), Bash(git diff --name-only), Bash(git ls-files --others --exclude-standard)
---

Verify build unit $ARGUMENTS of the Vibemail engine. The units and their verification sentences are in `build_sequence.md`.

**Report only. Do not fix, edit, stage, commit or install anything.** If a check fails, describe the failure and stop. Do not attempt a repair, and do not rerun checks with changed settings to make them pass.

If `$ARGUMENTS` is empty or not a number from 1 to 7, ask which unit to verify before running anything.

Run all three checks even if an earlier one fails, so the report is complete.

## Check 1: type check

Run `npx tsc --noEmit`.

Report whether it exits 0. If it does not, list every type error with its file, line and message.

## Check 2: tests

Run `npm test`.

Report the pass count, the fail count and the skipped count. For each failing test, give its name and the failure message. Report skipped tests as a problem, since the contract requires no skipped tests. If the command cannot run at all (for example, no Jest config or no test files), report that as a failure with the exact output.

## Check 3: modified files

Run `git diff --name-only` and list the files modified since the last commit. Also run `git ls-files --others --exclude-standard` and list untracked files, because a build unit mostly adds new files and `git diff` does not show them.

Compare every file to the expected scope for unit $ARGUMENTS:

| Unit | Expected scope |
|---|---|
| 1. Provider abstraction interface | `src/providers/`, `src/types/`, `tests/unit/` |
| 2. Gmail OAuth layer, token persistence, JWT issuance | `src/providers/gmail/`, `src/db/`, `src/middleware/`, `src/types/`, `api/v1/auth/`, `tests/` |
| 3. Sync and read layer | `src/sync/`, `src/db/`, `src/providers/gmail/`, `src/types/`, `tests/` |
| 4. Pub/Sub webhook receiver and watch renewal job | `src/webhook/`, `src/cron/`, `src/sync/`, `src/db/`, `src/providers/gmail/`, `src/middleware/`, `src/types/`, `tests/` |
| 5. Send layer | `src/send/`, `src/db/`, `src/providers/gmail/`, `src/types/`, `tests/` |
| 6. Vercel API function entry points | `api/`, `vercel.json`, `.env.example`, `src/index.ts`, `src/middleware/`, `src/providers/gmail/wire.ts`, `tests/` |
| 7. Integration tests | `tests/`, the Jest config file, `package.json` |

Always allowed: `CONTRACT.md`, `CLAUDE.md` and `build_sequence.md` (note them as documentation changes), and `package.json` or `package-lock.json` when a unit adds a dependency it needs.

Always flag, whatever the unit:
- anything in `supabase/migrations/` or `types/` (owned by the schema session)
- any `.env` file other than `.env.example`
- any file in another unit's scope

List each flagged file with the reason.

## Final report

Start with one of these two lines:

- **Unit $ARGUMENTS verified**: only when `tsc` exits 0, `npm test` has zero failures and zero skipped tests, and no file is outside the expected scope.
- **Unit $ARGUMENTS failed**: otherwise, followed by each specific failure: the type errors, the failing tests, the skipped tests, and the out-of-scope files.

Then show the three check results, briefly.
