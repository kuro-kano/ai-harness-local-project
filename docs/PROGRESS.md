# Progress: Phase 1 (Gateway + single session)

Branch: `phase-1` (from `phase-0`). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/p1-gateway-robust-torvalds-of-fd19d3b6-e1b3-4913-b7b9-0b20fe27006d.md` (revision 2 with amendments 1 to 4, approved 2026-12-07).

## Steps

- [x] Step 0. Design doc and progress file
- [x] Step 1. Shared contracts (`packages/shared`)
- [x] Step 2. Model Gateway, usage, approvals and budget services, migration 0001
- [ ] Step 3. Runner SessionService and the contract test with the real CLI
  - [ ] Once the contract test has run, update DESIGN.md with the real results: the D3 allowlist, the `/proc` measurement and the contract-test column of the SDK table. Replace every "not measured yet" note (details under "Owed to DESIGN.md after step 3").
- [ ] Step 4. AGENT.md loader and option mapping
- [ ] Step 5. Session core
  - [ ] `suppressAlwaysAllowRule`: store the card with `alwaysRules: null`. `POST /api/approvals/:id` with `allow_always` answers 400 `always_not_allowed`, and the fallback rule (exact Bash command or tool name) is never built for it.
  - [ ] Approval test for that case, with and without SDK suggestions, for Bash and another tool: 400, the card still pending, no `permission_rules` row, nothing sent to the runner; `allow_once` and `deny` still work.
- [ ] Step 6. Subscription ledger, caps and plan limits
- [ ] Step 7. Workspace scan
- [ ] Step 8. UI
  - [ ] Approval card: no "always" button when `alwaysRules` is null; with `defaultToNo`, Deny has the focus and Ctrl+Enter does not approve. Test both.
- [ ] Step 9. CSP, Docker and final check

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, this file is updated, and the step is committed on `phase-1` (only its files, never `.env`, nothing pushed).

## Now

- In progress: none.
- Next: step 3 (runner SessionService and the contract test with the real CLI). It has two stop points, see below.

## Stop points

- Step 3: if the CLI in gateway mode requests a path outside the D3 allowlist, stop and tell the user before choosing what to do.
- Step 3: show the DESIGN.md diff with the measured results before committing.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.

## Owed to DESIGN.md after step 3

- The measured `/proc/*/environ` result replaces "not measured yet" in "ข้อจำกัดที่รู้แล้ว", the P5 build prompt and the P5 roadmap row.
- The "Contract test" column of "ความต่างของ SDK" (rows 2, 6 and 10), and the note in "Model Gateway" item 3 that the allowlist has not been compared with the real CLI.

## Log

### Step 0
- Files: `docs/DESIGN.md`, `docs/PROGRESS.md` (the plan file outside the repo was amended first).
- Tests: typecheck and lint pass. `pnpm test`: 165 passed, 1 failed. The failure was there before step 0 (same result with these changes stashed): `apps/app/test/db.test.ts` "ships the same file in config/ and in the app image". The first-run wizard added two Ollama models to `config/models.yaml`, and that version was committed in Phase 0, so it no longer equals `apps/app/assets/models.yaml`. The user approved the fix: stop tracking `config/` and remove this test, as a separate commit before step 1.
- Decisions made on the way:
  - Migration 0001 moves from step 5 to step 2, because the gateway writes `usage.source` there.
  - "Today's spend" in the rail sums the same rows as the daily cap (`source = gateway`).
  - The D3 allowlist lives in `packages/shared`, so the gateway and the contract test use one copy.
- Known mismatch until step 3: `compose.yaml` still sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, which DESIGN.md no longer has. Step 3 removes it. No sessions run before then.

### Between steps 0 and 1: stop tracking `config/`
- Everything in `config/` except `.gitkeep` is ignored, like `data/`: app seeds `models.yaml` when it is missing, the wizard edits it, and `mcp.json` will hold MCP server tokens. Local files are unchanged.
- Files: `.gitignore`, `config/models.yaml` (untracked only), `apps/app/test/db.test.ts` (the comparison test removed), `docs/DESIGN.md` (P0 prompt, the ignore list).
- Tests: typecheck, lint and all 165 tests pass.
- Careful: `phase-0` still tracks `config/models.yaml`. Checking out that branch and coming back, or merging `phase-1` into a branch that tracks it, removes the local file. Back it up first.

### Step 1
- Files, shared: `src/usage.ts` (new), `src/api.ts`, `src/agent.ts`, `src/enums.ts`, `src/session-config.ts`, `src/rpc/methods.ts`, `src/rpc/jsonrpc.ts`, `src/index.ts`; tests `usage.test.ts` and `api.test.ts` (new), `schemas.test.ts`, `peer.test.ts`.
- Files, callers: app `services/runner-hub.ts`, `services/tasks.ts`, `db/schema.ts` (the enum only, no SQL), `test/helpers.ts`; runner `src/index.ts`, `test/connection.test.ts`; web `components/health-text.ts`, `components/rail-meters.tsx`, `lib/format.ts`, `test/status.test.tsx`; `docs/DESIGN.md` (the snapshot keeps MCP servers by name).
- Tests: typecheck and lint pass; 202 tests pass.
- Placeholders: `TaskDetail.pendingApprovals` is always `[]` until step 2, and `SessionDto.lastError` is always `null` until step 5.
- Decisions made on the way:
  - `SessionConfigSnapshot` (the type of `config_json`) refuses `env` and `mcpServers`. It keeps MCP server names, and each start reads their definitions from `config/mcp.json` again, because those can hold tokens.
  - `session.ended` has reason `idle_timeout`, `closed`, `exited` or `error`; `subtype` is null when there was no result.
  - A `message_delta` gives cache writes as one total: the 1h part known from `message_start` is kept and the rest counts as 5m.
  - Question answers travel as lists (`{ question: [labels] }`); app joins them into the SDK's comma-separated string in step 5.
- Decided by the user after step 1: follow the SDK's `suppressAlwaysAllowRule` and `defaultToNo` (DESIGN.md "การ์ด approval"). The first is enforced on the server too. See the sub-items of steps 5 and 8.

### Step 2
- Files, shared: `src/gateway.ts` (new: the D3 allowlist, `matchGatewayRoute`), `src/index.ts`; test `gateway.test.ts` (new).
- Files, app: migration `0001_usage_source_config_json`; `gateway/sse.ts`, `gateway/usage.ts`, `gateway/forward.ts`, `gateway/count-tokens.ts`, `services/approvals.ts`, `services/budget.ts` (new); `gateway/routes.ts`, `services/usage.ts`, `services/tasks.ts`, `servers/internal.ts`, `db/schema.ts`, `context.ts`, `harness.ts`; tests `gateway-usage.test.ts`, `gateway-forward.test.ts`, `budget.test.ts` (new), `gateway.test.ts`, `db.test.ts`, `helpers.ts`.
- Files, docs: `docs/DESIGN.md` ("Model Gateway" item 3: Ollama sessions use the same allowlist).
- Tests: typecheck, lint and build pass; 275 tests pass. The app tests also pass with TZ set to UTC, America/New_York and Asia/Bangkok. Nothing has run against the real Anthropic API or a real Ollama.
- `TaskDetail.pendingApprovals` is now real. `SessionDto.lastError` is still always `null` until step 5.
- Left for step 5: `POST /api/approvals/:id` calls `BudgetService.decide()`, and after "add" sends `BUDGET_RAISED_MESSAGE` to the session; a message or Resume closes an old budget card with `ApprovalsService.expirePending()`.
- Decisions made on the way:
  - The allowlist applies to every provider, not only Claude. Ollama's other `/v1` paths would not be metered, and `..` could reach its native API (`/api/delete`).
  - A cap counts as exceeded when the amount used is equal to it or above.
  - Usage is stored before the client can read `message_stop`, so the next request already meets the new totals.
  - A second breach updates the pending budget card instead of adding one. A session that is no longer `running`, `idle` or `waiting` is refused without a card.
  - The budget card also sets the task to `waiting`. Stop sets it to `idle` only when no other session of the task is active.
  - A ledger row stores the models.yaml id that priced the call, so dated ids group with their model. A Claude model with no price at all is stored at $0 with a warning in the log.
  - If models.yaml cannot be read, `POST /v1/messages` fails before the call, because it could not be priced.
  - On shutdown, open streams are cut and their usage so far is stored.
  - api_key mode without `ANTHROPIC_API_KEY`: the gateway answers 401 `authentication_error`.
- Known limits:
  - Node's `fetch` gives up after 5 minutes without response headers. A slow local model with a long prompt could hit that and get a 502, which Claude Code should retry. Not tested.
  - When the client disconnects mid-stream, output tokens are undercounted, because the final count never arrived.
