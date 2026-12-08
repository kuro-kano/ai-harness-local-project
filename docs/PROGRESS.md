# Progress: Phase 1 (Gateway + single session)

Branch: `phase-1` (from `phase-0`). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/p1-gateway-robust-torvalds-of-fd19d3b6-e1b3-4913-b7b9-0b20fe27006d.md` (revision 2 with amendments 1 to 4, approved 2026-12-07).

## Steps

- [x] Step 0. Design doc and progress file
- [x] Step 1. Shared contracts (`packages/shared`)
- [x] Step 2. Model Gateway, usage, approvals and budget services, migration 0001
- [x] Step 3. Runner SessionService and the contract test with the real CLI
  - [x] The gateway waits for a silent Ollama longer than Claude Code does
  - [x] Once the contract test has run, update DESIGN.md with the real results: the D3 allowlist, the `/proc` measurement and the contract-test column of the SDK table. Replace every "not measured yet" note.
- [x] Step 4. AGENT.md loader and option mapping
  - [x] Ollama sessions, and only those, get `API_FORCE_IDLE_TIMEOUT=0` in their env. Test it for Ollama and for Claude in both auth modes.
- [x] Step 5. Session core
  - [x] `suppressAlwaysAllowRule`: store the card with `alwaysRules: null`. `POST /api/approvals/:id` with `allow_always` answers 400 `always_not_allowed`, and the fallback rule (exact Bash command or tool name) is never built for it.
  - [x] Approval test for that case, with and without SDK suggestions, for Bash and another tool: 400, the card still pending, no `permission_rules` row, nothing sent to the runner; `allow_once` and `deny` still work.
- [x] Step 5 follow-up, decided by the user before step 6: "always" on file cards, and `DesignSync`
- [x] Step 6. Subscription ledger, caps and plan limits
- [x] Step 6 follow-up, decided by the user: no "always" for reads, `/proc` and `/sessions` denied, tools by name
- [x] Second step 6 follow-up, decided by the user before step 7: one folder per session instead of the `/sessions` rule
- [x] Step 7. Workspace scan
- [x] Step 8. UI
  - [x] Plan limit card: `SessionDto.limit` has the window, the reset time and `extraUsage`.
  - [x] Approval card: no "always" button when `alwaysRules` is null; with `defaultToNo`, Deny has the focus and Ctrl+Enter does not approve. Test both.
- [x] Step 8 follow-up, decided by the user before step 9: the lamp of an idle task follows its main session
- [x] Step 9. CSP, Docker and final check
  - [x] CSP, the `GATEWAY_URL` of the app image, all checks and `docker compose build`
  - [x] api_key mode: when the gateway gets a 401 from Anthropic, mark the session `error` and Claude health red at once, instead of waiting about 3 minutes for the CLI's retries.
  - [x] Definition of done a to i on the built images, with a fake API
  - [x] Changes from the user's UI test: $5 budgets, status strip instead of the right panel, Enter sends, Harness text in the system prompt
  - [x] Definition of done a to i, run by the user: all passed (reported 2026-12-08)
- [x] Step 9 follow-up, asked for by the user before step 10: contrast of the tool rows, and a backlog item for prompt history (docs only)
- [x] Second step 9 follow-up, asked for by the user before step 10: tool icons and names in the accent colour, and diff colours
- [x] Step 10. Secrets by file descriptor. Only after the P1 Definition of done passes, and before P3.
  - [x] Pass `CLAUDE_CODE_OAUTH_TOKEN` and `RUNNER_SECRET` by file descriptor: `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` through the SDK's `spawnClaudeCodeProcess`, plus a start wrapper for the runner. Never through `CLAUDE_BG_AUTH_SNAPSHOT_PATH`.
  - [x] Run the `/proc` contract tests a second time, to show that the change worked. The first run was in step 3; its results are in that step's log and show both secrets.
  - [x] Review the reviewer's `Bash(npm test *)`: it runs repository code without approval, and step 3 showed that such code can read the tokens. Propose options to the user before changing it. The user chose to ask for approval on every run.
- [x] After step 10, asked for by the user before P2: age and refresh button of the plan limits in the rail

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, this file is updated, and the step is committed on `phase-1` (only its files, never `.env`, nothing pushed).

## Now

- In progress: none. All steps of Phase 1 are done.
- Next: Phase 2, when the user starts it.

## Stop points

- Any SDK upgrade: if the CLI in gateway mode requests a path outside the D3 allowlist (the contract test fails), stop and tell the user before choosing what to do. With 0.3.337 it does not.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.

## Notes for later phases

- P3 and again P5, the reviewer's `npm test`: revisit the approval on every run (DESIGN.md "`npm test` ของ `reviewer`" and both prompts).
- P5, `PreToolUse` hook: it allows only `/workspaces` and the session's own `/sessions/<session id>` (DESIGN.md, P5 prompt).
- P5, fork: the transcript has to be copied into the new session's folder first.
- P5, Bash isolation: the SDK's `sandbox` option was checked in the runner image and works there without forcing permission mode `default`. The measurements and open points are in DESIGN.md (P5 prompt, commit 1d58c39). Show the user the choices before building it.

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
  - When the client disconnects mid-stream, output tokens are undercounted, because the final count never arrived.

### Step 3
- Files, runner: `src/async-queue.ts`, `src/query-options.ts`, `src/app-channel.ts`, `src/sessions.ts` (new); `src/connection.ts`, `src/handlers.ts`, `src/index.ts`, `src/workspace.ts`; tests `contract.test.ts`, `sessions.test.ts`, `app-channel.test.ts`, `query-options.test.ts` (new), `workspace.test.ts`, `connection.test.ts`; test helpers `fake-app.ts`, `fake-anthropic.ts`, `fake-query.ts` (new).
- Files, app: `gateway/forward.ts`, `gateway/routes.ts`, `package.json` (undici 7.30.2); test `gateway-forward.test.ts`.
- Files, other: `compose.yaml` (the scrub variable removed), `pnpm-lock.yaml`, `docs/DESIGN.md`.
- Tests: typecheck, lint and build pass; 323 tests pass. The contract test runs the real runner and the bundled CLI against loopback fakes (about 15 s, needs `openssl`). It also passed inside the runner image with the compose.yaml restrictions and no network. Nothing has run against the real Anthropic API or a real Ollama.
- Contract test results (SDK 0.3.337), all in DESIGN.md too:
  - Gateway mode calls only `POST /v1/messages`, so the allowlist holds.
  - `env` in Bash shows no plan token, `RUNNER_SECRET` or `APP_INTERNAL_URL`.
  - `/proc/*/environ` shows both secrets to Bash, on the host and in the container. `npm test` reads them without an approval under the seeded reviewer's rule and under an "Always" rule. A plain `cat` asks for approval in `acceptEdits`; Read refuses the file (so does Grep, checked by hand). Sandboxing Bash is the first P5 item.
  - Resume after a kill with a pending approval works, both when only the runner dies and when the CLI dies with it.
- Decisions made on the way:
  - `strictMcpConfig: true` in every session: only the MCP servers app sends are used.
  - `runner.hello` also lists sessions that ended while app was away, until their `session.ended` is delivered. Otherwise app would mark them interrupted before reading the result.
  - On SIGTERM the runner leaves the channel first and then ends its sessions, so app sees them as interrupted, not closed.
  - `session.close` ends the process at once. The idle timeout closes the input and kills the process if it has not exited after 10 s. A session that never gets a message also times out.
  - Starting a session that is still closing waits for the old process, because both use one transcript.
  - If `permission.request` fails for any reason other than a lost connection, the call is denied. Until step 5 adds the handler in app, that means every call that asks.
  - The event buffer holds 16 MB.
  - undici is pinned to the version inside Node 24 (7.30.2), because its Agent is passed to Node's own `fetch`. Check it when Node's major version changes.
- Left for step 5: after `permission.cancelled`, app should still answer the open `permission.request`; the runner ignores the answer, but the request stays in memory until then or until a reconnect.
- Known limits:
  - Events sent into a connection that is already dead but not yet noticed are lost, because the channel has no acknowledgements.
  - Claude Code gives up on a silent model after 360 s and retries. With `API_FORCE_IDLE_TIMEOUT=0` it waits the 600 s of `API_TIMEOUT_MS` (both measured). The user decided to set it for Ollama sessions; step 4 does it.
- Checked for the user, nothing implemented: can Claude Code get the plan token other than from `CLAUDE_CODE_OAUTH_TOKEN`? Read in CLI 2.1.337 and run with fake tokens. "Works" means the fake API received the token with the OAuth beta header; whether the real API accepts it was not tested.
  - `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=<n>`: works. The token was in no `/proc/*/environ` and not on disk. The SDK opens no extra descriptor, so it needs the `spawnClaudeCodeProcess` option.
  - `CLAUDE_BG_AUTH_SNAPSHOT_PATH=<file>`: works, and the CLI deletes the file after reading it. Readable on disk until then; made for the CLI's own background sessions.
  - `.credentials.json` in `CLAUDE_CONFIG_DIR`: works, but stays on disk, readable by Bash.
  - `apiKeyHelper`: sends the token as an API key and without the OAuth beta header, so it is not plan login.
  - The SDK's `getOAuthToken` callback: never called. It is not in the types, and the CLI accepts it only from Anthropic's own apps.
  - The runner process has its own copy of both secrets in its environ. An `exec` wrapper that moved a fake secret to a descriptor cleared it in the runner image.
  - Reading the memory of the `claude` process was refused on this machine (`ptrace_scope` is 1); that is a kernel setting, not something the harness controls.

### Step 4
- Files, app: `src/agents/parse.ts`, `src/agents/service.ts`, `src/agents/seed.ts`, `src/agents/watcher.ts`, `src/sessions/config-builder.ts`, `src/services/mcp.ts`, `src/routes/agents.ts` (new); `assets/agents/<name>/AGENT.md` for the seven agents (new); `src/context.ts`, `src/harness.ts`, `src/routes/api.ts`, `package.json` (gray-matter); tests `agents.test.ts`, `config-builder.test.ts` (new).
- Files, other: shared `src/agent.ts` (a clearer message for `tools`); runner `test/query-options.test.ts` (the idle timeout reaches the CLI); `pnpm-lock.yaml`; `docs/DESIGN.md` (the format of `mcp.json`, and rules are merged on every start).
- Tests: typecheck, lint and build pass; 405 tests pass after the follow-up below. The app image was built and run with temporary folders: it seeds the agents, and edits on the host reach the watcher through the bind mount. Nothing has run against the real Anthropic API or a real Ollama.
- `API_FORCE_IDLE_TIMEOUT=0` is set for Ollama sessions in both auth modes, and for Claude in neither.
- Checked by hand with the real CLI and the fake API (SDK 0.3.337), no test kept:
  - In `dontAsk`, Read, Glob and Grep work inside the workspace without a rule, so no seeded agent has them in `allow`.
  - `Read` or `Write` in `allow` also covers paths outside the workspace. `Edit(./**)` lets Write work inside the workspace only; `Write(./**)` does nothing.
  - `Bash(git diff *)` and `Bash(npm test *)` also match the bare commands.
  - AskUserQuestion always reaches `canUseTool` in `default`, even when a rule allows it, and is always refused in `dontAsk`.
  - In plan mode WebFetch is missing when Claude Code cannot read `/api/claude_code/policy_limits`. The contract test's fake API has no such path, so its plan sessions have no WebFetch.
- Decisions made on the way:
  - The snapshot leaves out `permission_rules`. `buildSessionConfig()` merges the current ones on every start and resume, so a removed rule does not live on in old sessions.
  - `mcp.json` has the format of Claude Code's `.mcp.json`. The name `harness` and names with `__` are refused, because `mcp__harness__*` is allowed in every session. Errors never quote the file.
  - Worker sessions deny AskUserQuestion and Ollama sessions deny WebSearch, which also takes them out of the `claude_code` preset.
  - `allow` lists that DESIGN.md does not give: `assistant` has WebSearch only, so WebFetch asks; `local-helper` has `Edit(./**)`.
  - A model or MCP server that is missing is a warning on the Agents page and stops a new session (400 `agent_not_ready`).
  - The front matter is parsed with the `yaml` package inside gray-matter, for line numbers. Any other language after `---` is refused before gray-matter sees it.
- Left for step 5:
  - `GATEWAY_URL` in `config.ts`.
  - A new session: `agents.forSession()`, then `buildSnapshot()`. Every start: `mcp.pick(snapshot.mcp)`, then `buildSessionConfig()`. Store the `auth` it returns in `config_json`.
- Known limits:
  - On a new install the agents are seeded before the wizard runs, so `local-helper` keeps a placeholder model and a warning until its AGENT.md is edited.
  - A main agent in `dontAsk` cannot ask the user questions. None of the seeded ones is.
- Follow-up, decided by the user: `researcher` has `allow: [WebSearch, WebFetch, "Edit(./**)"]`, because it reads untrusted pages and can send data out through WebFetch.
  - Files: `assets/agents/researcher/AGENT.md`, `docs/DESIGN.md` (the example, the agent table and the reason), app `test/config-builder.test.ts`, runner `test/contract.test.ts`.
  - The other six were checked: none had an unscoped file tool in `allow`, so none changed. A test now fails if a seeded agent gets one, in any mode.
  - Contract test with the researcher's real options: Read, Grep and Write work inside the workspace without `canUseTool`. A transcript, another workspace, `..`, a symlink that leads out, Glob, Grep and Write outside are denied; Read refuses `/proc` files by itself.
  - Checked by hand: the reviewer's `Bash(git diff *)` does not reach outside files either (`--no-index`, `--output`). Its `Bash(npm test *)` still runs code from the repository, as step 3 measured.

### Step 5
- Files, app: `src/sessions/manager.ts`, `src/sessions/calls.ts`, `src/sessions/messages.ts`, `src/sessions/always-rules.ts`, `src/routes/sessions.ts`, `src/services/session-events.ts`, `src/services/session-status.ts`, `src/services/permission-rules.ts` (new); `src/config.ts` and `Dockerfile` (`GATEWAY_URL`), `src/context.ts`, `src/harness.ts`, `src/routes/api.ts`, `src/services/approvals.ts`, `budget.ts`, `health.ts`, `runner-hub.ts`, `tasks.ts`, `workspaces.ts` (`scan()`, without the endpoint); tests `sessions.test.ts`, `session-messages.test.ts` (new), `helpers.ts`.
- Files, shared: `src/permission-rule.ts` (new), `src/agent.ts`, `src/session-config.ts`, `src/api.ts`, `src/index.ts`; test `permission-rule.test.ts` (new).
- Files, other: runner `test/contract.test.ts`, `test/fake-anthropic.ts`; `docs/DESIGN.md` ("การ์ด approval", Stop, rows 7 to 9, 11 and 12 of the SDK table).
- Tests: typecheck, lint and build pass; 485 tests pass, 21 of them contract tests. Once by hand, real app, real runner and real CLI with only the API faked: "always", a kill with a card pending, resume in the other auth mode, a cost in the ledger. Nothing has run against the real Anthropic API or a real Ollama.
- `SessionDto.lastError` is now real.
- Decisions made on the way:
  - "Always" is also not offered when no rule can mean this exact command: a rule Claude Code would split into several (`Bash(echo "), Write, (")` allows Write everywhere, measured), and a Bash command with `*` for which the SDK suggests no rule. AGENT.md and `session.start` refuse rules that split, too.
  - Creating a task writes nothing until the checks and the scan have passed. If the runner then refuses the start, the task stays with `start_failed`, and Resume sends the request again.
  - A message or Resume that fails changes nothing: not the status, not the cards, not the transcript. Runner away: 503 `runner_offline`; for a card: 409, as DESIGN.md says.
  - Stop works without a runner. The runner's next hello lists the session, and app closes it.
  - A message sent in the middle of a plan turn joins that turn, even after a change to api_key. The next turn goes through the gateway.
  - An answer that was lost with the connection is repeated when the runner asks again about the same call with the same input.
  - Done answers 409 `task_active` while a session works or waits. A later message opens the task again.
  - App's own events are `harness.message`, `harness.error` and `harness.not_run`. The session budget is never above the task's.
- Left for step 6: the usage tracker needs each `stream_event` and message of plan sessions; `SessionManager.event()` is the place. Setting `limited` from a rejected limit, its resume message and the auto-resume timers. The statuses already keep `limited` over a failed result.
- Left for step 7: `GET /api/workspaces/:name/scan` and saving `tree_hash`.
- Known limits:
  - With a wrong API key, a gateway session stays `running` for about 3 minutes while Claude Code retries the 401, and only then shows the error. Step 9 changes this.
  - A message that was still queued when the user pressed Stop is in the transcript, but the agent may never read it.
  - If the runner dies between a session's first `init` and the first write of its transcript, Resume fails with "No conversation found".

### Step 5 follow-up
- Files: app `src/sessions/always-rules.ts`, `calls.ts`, `manager.ts`; shared `src/session-config.ts`; tests `session-messages.test.ts`, `sessions.test.ts`, runner `contract.test.ts`, `fake-anthropic.ts`; `docs/DESIGN.md` (the always-denied tools, "การ์ด approval", rows 7 and 13 of the SDK table, known limits).
- Tests: typecheck, lint and build pass; 501 tests pass, 24 of them contract tests.
- Decided by the user: a Write or Edit card offers "always" only inside the workspace and stores `Edit(./**)`; `DesignSync` is always denied; the contract test fails on a preset tool that is neither expected nor denied.
- Decisions made on the way:
  - `NotebookEdit` follows the same rule, and a bare `Read`, `Glob` or `Grep` is never stored either. Read through a symlink that leads out comes without a suggestion, so the bare `Read` would have been stored.
  - The fake API now answers `policy_limits`. Without that answer Claude Code leaves out WebFetch and DesignSync in plan mode.
- For the user to know:
  - Claude Code still asks about files it protects (`.git/config`, `.mcp.json`, `.claude/settings.json`) after `Edit(./**)`, so "always" on such a card does not stop the question. In `acceptEdits` these are the only cards for files in the workspace.
  - "Always" on a Read outside the workspace stores the folder the SDK suggests, for example `Read(//sessions/**)`. Unchanged, not decided.
  - Anthropic can turn on more preset tools with a server-side flag, without an SDK upgrade. The contract test cannot see that.

### Step 6
- Files, app: `src/sessions/usage-tracker.ts`, `src/services/plan-limits.ts` (new); `src/sessions/manager.ts`, `src/sessions/messages.ts`, `src/services/usage.ts` (`record()` can update a row and returns its id), `src/services/tasks.ts`, `src/gateway/usage.ts`, `src/context.ts`, `src/harness.ts`; tests `usage-tracker.test.ts`, `plan-limits.test.ts` (new), `sessions.test.ts`, `helpers.ts`.
- Files, other: shared `src/api.ts` (`SessionLimit`, `harness.limited`, `SessionDto.limit`); runner `test/contract.test.ts`, `test/fake-anthropic.ts` (rate limit headers, messages with two blocks); `docs/DESIGN.md` (ledger, "Plan limits", rows 3 to 5 of the SDK table, known limits).
- Tests: typecheck, lint and build pass; 539 tests pass, 27 of them contract tests. Once by hand, real app, real runner and real CLI with only the API faked: a cap reached during a tool call, at an approval and at the end of a turn, "add", and a limit that resets. Nothing has run against the real Anthropic API, so the real rate limit headers have not been seen.
- Measured with the CLI and fake headers:
  - `rate_limit_event` is sent only when something changes. A second refused call has no event.
  - With extra usage turned on in the claude.ai account, the event also says `rejected`, but the session goes on and spends credit.
  - Claude Code makes a background call on Haiku that is in `result.modelUsage` and in no message, so the ledger misses it until P4.
- Decisions made on the way:
  - `rejected` with extra usage follows DESIGN.md to the letter: app interrupts after the first such message and the session is `limited`. A turn that had just finished stays `idle`. Each message sent before the reset can still use extra usage for one API message.
  - Otherwise a session becomes `limited` when its turn ends with a 429 while a limit is known, not at the event itself.
  - The reset time is stored as a `harness.limited` event, and the timers are set again at every `runner.hello`.
  - A session does not continue by itself once Claude auth is api_key. If it cannot be opened, it shows `start_failed`.
  - Reaching a cap with the last message of a turn shows the budget card too.
  - The 5-hour threshold counts as passed when the usage is equal to it or above, like the caps.
- Known limits:
  - Caps are checked after a message only, so a message sent without raising the budget runs one more API message before the next card.
  - If app restarts in the middle of an API message, its input can be counted twice.
  - Turning auto-resume on after a limit has reset has no effect until the runner reconnects; Resume works.
- Left for P3: the worker queue calls `planLimits.holdNewWorkers()`.

### Step 6 follow-up
- Decided by the user: a session that reaches extra usage stops, as built in step 6; no "always" for reads outside the workspace; `Read(//proc/**)` and `Read(//sessions/**)` denied for every agent; `tools: claude_code` sent as a list of names; unknown tools in `system/init` shown in the log and in health.
- Files, shared: `src/session-config.ts` (`ALWAYS_DENIED_PATHS`, `ALWAYS_DENIED`, `CLAUDE_CODE_TOOLS`; `tools` is a list only), `src/permission-rule.ts` (`ToolName`), `src/agent.ts`, `src/api.ts` (health code `unexpected_tools`); `test/schemas.test.ts`.
- Files, app: `src/sessions/config-builder.ts` (`unexpectedTools()`), `src/sessions/always-rules.ts`, `src/sessions/manager.ts`, `src/sessions/messages.ts`, `src/services/health.ts`; tests `config-builder`, `session-messages`, `sessions`, `agents`, `helpers.ts`.
- Files, other: runner `src/query-options.ts`, `test/query-options.test.ts`, `test/contract.test.ts`; web `src/components/health-text.ts`, `test/status.test.tsx`; `docs/DESIGN.md`.
- Tests: typecheck, lint and build pass; 548 tests pass, 31 of them contract tests.
- Measured with the real CLI:
  - The two rules deny Read, Glob and Grep without a card, also through a symlink, and Write and Edit too. A search from a folder above skips those files.
  - Claude Code also denies Bash commands whose path it can read, such as `cat /proc/version`. Programs (`node`, `npm test`) and loops over `/proc/*` still get through.
  - The SDK suggests `Read(//folder/**)` for a Bash command that reads outside the workspace, so such a card has no "always" either.
  - `tools: ['default']`, in any case, is the whole preset, so the schema refuses that name.
- Side effect of `Read(//sessions/**)`, because `CLAUDE_CONFIG_DIR` is `/sessions`: an agent cannot open its own long tool results (it sees the first 2 KB), plan mode cannot write its plan file, and the memory folder named in the `claude_code` prompt is refused. Built as decided; what to do about it is for the user.
- A session stored with the SDK's preset (before this change) is refused on resume. There was no UI yet to create one.

### Step 6, second follow-up
- Decided by the user: `Read(//sessions/**)` is dropped, each session gets its own `/sessions/<session id>`, app refuses calls that reach another session's files without a card, and Claude Code's memory is off. Also: AGENT.md refuses a bare Read, Edit or Write in `allow`, and the P5 hook allows only `/workspaces` and the session's own folder (noted in DESIGN.md).
- Files, shared: `src/permission-rule.ts` (`AllowRule`), `src/agent.ts`, `src/session-config.ts` (the rule dropped; the session id must be one folder name), `src/rpc/methods.ts` (`sessionsDir` in `runner.hello`); tests `permission-rule`, `schemas`, `peer`.
- Files, app: `src/sessions/session-files.ts` (new), `src/sessions/calls.ts`, `src/sessions/manager.ts`; tests `session-files.test.ts` (new), `sessions`, `agents`, `helpers.ts`.
- Files, runner: `src/query-options.ts`, `src/sessions.ts`, `src/index.ts`, `src/config.ts`; tests `contract`, `query-options`, `sessions`, `connection`.
- Files, docs: `docs/DESIGN.md` ("ขอบเขตไฟล์", "โฟลเดอร์ของ session", the env table, rows 14 to 16 of the SDK table, P5, known limits).
- Tests: typecheck, lint and build pass; 606 tests pass, 33 of them contract tests. Nothing has run against the real Anthropic API.
- Measured with the real CLI:
  - In a folder shared by all sessions, dropping the rule alone would let an agent read every transcript of its workspace without `canUseTool`, even in `dontAsk`. That is why each session has its own folder.
  - The same is true of the output of background commands, in `/tmp`.
  - In `dontAsk`, a bare Read, Write, Edit, NotebookEdit, Glob or Grep in `allow` opens another session's files. So do `Read(//**)`, `Read(//*)`, `Read(///**)` and `Edit(//**)`.
  - With memory off, the prompt names no memory folder and `MEMORY.md` is not loaded. An agent can still write files there, in its own folder only.
  - A resume with an unfinished background command starts with an empty turn, so the session shows `idle` for a moment. Such a turn also counts as a successful session for Claude health.
- Decisions made on the way:
  - `CLAUDE_CODE_TMPDIR` is `tmp` in the session's folder, because of the background output.
  - AGENT.md also refuses bare NotebookEdit, Glob and Grep, paths that start at the root of the disk, and paths in `//sessions`, because they open the same files. `deny` still takes bare names.
  - A Bash command is refused when Claude Code reports such a path or the command contains another session's folder. The text `/sessions` alone is not enough, because it is also a common URL path.
- Known limits: a program run by Bash can still open the files once the command is allowed, and `grep -r` from `/` shows a card instead of being refused.
- A transcript stored directly in `sessions/` (before this change) cannot be resumed. There were none on this machine.

### Step 7
- Files, runner: `src/workspace.ts`; test `workspace.test.ts`.
- Files, app: `src/services/workspaces.ts`, `src/routes/api.ts` (`GET /api/workspaces/:name/scan`); tests `api.test.ts`, `sessions.test.ts`, `helpers.ts`.
- Files, docs: `docs/DESIGN.md` (the endpoint, and the limits of `workspace.scan`).
- Tests: typecheck, lint and build pass; 616 tests pass. The endpoint was tested with a fake runner and the scan with real folders, not yet together in Docker.
- Decisions made on the way:
  - A subfolder that the runner cannot read, or that disappears during the scan, is left out. Before, it failed the scan and with it New task.
  - A workspace without its folder gives 404 `workspace_folder_missing`, for the endpoint and for New task. An unknown name gives 404 `workspace_not_found` and never reaches the runner.
  - Every scan saves `tree_hash`, also the one for a new task. `updated_at` changes only when the hash does.
  - The hash also covers the paths beyond the first 2,000.
- Left for step 8: the Workspaces page shows `truncated`, `claudeMdTruncated` and the two 404s.
- Left for P4: the summary is recomputed when the tree hash changes, so compare it with the hash the summary was made from. `tree_hash` is always the latest scan.

### Before step 8: P5 open item
- Asked for by the user, committed alone (1d58c39): DESIGN.md says that a hook cannot stop a program run by Bash from reading `/sessions`, and what the SDK's `sandbox` option does inside Docker.

### Step 8
- Files, web, new: `src/lib/transcript.ts`, `tools.ts`, `highlight.ts`, `error-text.ts`, `file-tree.ts`; `src/stores/transcripts.ts`; `src/components/transcript.tsx`, `tool-row.tsx`, `change-view.tsx`, `code-block.tsx`, `markdown.tsx`, `create-workspace.tsx`, `agent-editor.tsx`, `cards/`; `src/pages/new-task.tsx`, `agents.tsx`, `workspaces.tsx`; `src/zod-config.ts`; tests `transcript`, `live`, `cards`, `pages`, `highlight`, `events.ts`.
- Files, web, changed: `package.json`, `vite.config.ts`, `src/main.tsx`, `App.tsx`, `styles.css`, `lib/format.ts`, `lib/queries.ts`, `lib/ws.ts`, `stores/ui.ts`, `components/composer.tsx`, `details-panel.tsx`, `rail.tsx`, `session-line.tsx`, `pages/home.tsx`, `placeholder.tsx`, `setup.tsx`, `task-view.tsx`; `test/utils.tsx`.
- Files, other: shared `src/status.ts` (`ACTIVE_STATUSES`, `RESUMABLE_STATUSES`); app `services/session-status.ts` and `sessions/manager.ts` (use them), `services/tasks.ts` (the bug below), `test/budget.test.ts`; `pnpm-lock.yaml`.
- Tests: typecheck, lint and build pass; 677 tests pass, 84 of them web tests.
- Looked at in headless Chrome: the production build on a throwaway app with a fake runner. Seen: Task view with the approval, question, budget and error cards, New task, Agents and Workspaces; dark and light between them, and the approval card at 500 px. Not seen in a browser, only tested in jsdom: streaming text, the plan limit and interrupted cards, and saving an agent. Nothing has run with the real runner, the real Anthropic API or in Docker.
- Found in the browser and fixed:
  - `SessionDto.costUsd` was always 0 (app, since before this step): the subquery compared `session_id` with the id of the usage row. Budgets were not affected, they use their own query.
  - Vite put small fonts into the CSS as `data:` URLs, which `font-src 'self'` blocks. Fonts are always files now.
  - Zod's test for `new Function` was reported as a `script-src` violation. `jitless` turns it off in the browser.
- CSP, for step 9: with today's `style-src 'self'`, a task with highlighted code reports no violation and Monaco reports about 200. With `'unsafe-inline'` in `style-src`, no page that was opened reports any, so nothing else has to change.
- Decisions made on the way:
  - Left out of the plan's packages: `@monaco-editor/react` (its loader takes Monaco from a CDN by default) and `hast-util-to-jsx-runtime` (Shiki's tokens are rendered as React elements directly).
  - Monaco is loaded only on the Agents page (about 1 MB compressed). Tab leaves the editor. AGENT.md is coloured as Markdown.
  - Only the oldest card takes the focus, and only from nothing or an empty text field. A normal card focuses itself, so Enter or Space alone never approves; Ctrl+Enter does. With `defaultToNo`, Ctrl+Enter does nothing anywhere in the card.
  - HTML from an agent is shown as text, and pictures are links, so an agent cannot make the browser call an address.
  - Changed files in the details panel come from successful Edit, Write and NotebookEdit calls. Changes made by Bash are not in the list.
  - Agent drafts survive a visit to another page, not a reload; the browser asks before closing the tab.
  - Highlighting covers 26 languages; code over 50,000 characters stays plain.
- Known limit: app stores a message before the runner has it and removes it if that fails. A browser that reads the history in exactly that moment shows the message, and can miss the next event, until the task is opened again.

### Step 8 follow-up
- Decided by the user: with nothing at work, the rail shows a task red with "ผิดพลาด" when its main session is `error`, amber with "ถูกขัดจังหวะ" when it is `interrupted` or `limited`, otherwise green as before. How worker failures affect the lamp is an open item in the P3 prompt.
- Files: shared `src/status.ts`, `src/api.ts` (`TaskListItem.mainStatus`), `test/schemas.test.ts`; app `src/services/tasks.ts`, `test/sessions.test.ts`; web `src/components/rail.tsx`, `test/status.test.tsx`; `docs/DESIGN.md` (the lamp table, the P3 prompt).
- Tests: typecheck and lint pass; 681 tests pass. In an earlier run one contract test failed ("a session opens its own long tool results and plan file"): it reads only the last API call, and another call can come in between. Fixed in step 9.
- Decision made on the way: a `limited` main session keeps its task `running`, not `idle`, so the lamp is amber for that case too. The task's status did not change.
- A task stopped with the Stop button is amber too, because Stop makes its session `interrupted`.

### Step 9
- Files, app: `src/servers/public.ts` (the CSP), `src/gateway/errors.ts`, `src/gateway/routes.ts`; tests `security`, `gateway-forward`, `sessions`.
- Files, other: runner `test/contract.test.ts`, `test/fake-anthropic.ts`; web `index.html`, `src/components/ui/native-select.tsx` (comments only); `docs/DESIGN.md` ("Model Gateway" item 5, row 9 of the SDK table). The app Dockerfile has had `GATEWAY_URL` since step 5.
- Tests: typecheck, lint, build and `docker compose build` pass; 683 tests pass, 33 of them contract tests.
- The 401: the gateway adds `x-should-retry: false` to a 401 from Anthropic, and to its own when there is no key. Claude Code then ends the turn at once, and the existing code for a failed login marks the session and health. Measured with the real CLI: 44 ms instead of 179 s. The contract test checks it, because it depends on the CLI.
- Definition of done, run by a script on the built images with compose.yaml, throwaway folders and secrets, and the contract test's fake API instead of Anthropic:
  - a to h pass in subscription mode. c and e were repeated in api_key mode, and a refused key turned the session and health red in under a second.
  - i passes in headless Chromium: highlighted TypeScript, Monaco, and no CSP violation on Login, Task view, New task, Agents, Workspaces and Settings. An inline script is still blocked, and the pages load nothing from another host.
  - Not checked: a real token, a real API key, real rate limits, and a real model on Ollama.
- Fixed on the way: the contract test about plan files read only the last API call, which can be a background call.
- For the user to know:
  - For Anthropic's message "invalid x-api-key" Claude Code writes "Not logged in · Please run /login", also in api_key mode. The error card shows that text as the detail; its Thai help and health do say to fix `.env`.
  - Thai inside monospaced text (`agents/<ชื่อ>/AGENT.md` on the Agents page) uses a font of the system. Without a Thai font there it shows boxes, as in the test container.

### Step 9, changes from the user's UI test
- Decided by the user, all in one commit before step 10:
  - Session budget $5.00 in every seeded AGENT.md, and for an agent without `budget_usd`. The field was required before, so there was no fallback; now it is optional.
  - Default task cap $2.00 to $5.00. The default daily cap was $5.00 already and stays. How caps work did not change.
  - No right-hand panel. A status strip above the composer, and the details in a popover behind ⋯, without the cost section; the budget bar only from 80%. The transcript takes the full width.
  - Enter sends, Shift+Enter starts a new line, and an Enter of the input method does not send.
  - Every session gets a Harness text in its system prompt: name the missing tool and suggest an agent that has it. The `assistant` agent had told the user to use Claude Code.
- Files, shared: `src/agent.ts` (`DEFAULT_SESSION_BUDGET_USD`), `src/settings.ts`, `test/schemas.test.ts`. App: `assets/agents/*/AGENT.md`, `src/sessions/config-builder.ts` (`HARNESS_PROMPT`); tests `agents`, `config-builder`, `security`, `sessions`.
- Files, web: `src/components/session-strip.tsx` (was `details-panel.tsx`), `src/components/ui/popover.tsx` (new), `composer.tsx`, `transcript.tsx`, `cards/budget-card.tsx`, `src/pages/task-view.tsx`, `src/pages/agents.tsx` (the template), `src/stores/ui.ts`, `src/styles.css`; tests `live`, `cards`. Docs: `docs/DESIGN.md`, `docs/ui/README.md`.
- Tests: typecheck, lint, build and `docker compose build` pass; 690 tests pass.
- Looked at in headless Chromium, with the production build, the CSP and a fake API: the strip, the popover (Esc, a click outside, a low and a narrow window), the approval card, both themes, and Enter during a composition. No CSP violation. The new system prompt has not been tried with a real model.
- Decisions made on the way:
  - Resume stays in the popover next to Stop: after the daily cap was raised it is the only button that goes on.
  - The limit of 68 characters per line in the transcript is gone too, or the text would not use the width.
  - Context is "—" in the strip and an empty meter in the popover until P4. The plan history of P2 moves from the right panel to the popover.
  - New task still starts with Ctrl+Enter only; Enter is a new line there.
- Seeding never changes what exists, so a running installation keeps its AGENT.md files and saved caps until they are changed there. Old sessions keep their budget and system prompt.

### Step 9 follow-up: tool rows
- The user went through the Definition of done a to i, and everything passed.
- Files: web `src/components/tool-row.tsx`; `docs/DESIGN.md` (the transcript in "UI/UX design", a new "Backlog" under "Roadmap" with "Prompt history (↑/↓)", not implemented).
- No new token. Resting: border `--line`, tool name in weight 600. Hover and keyboard focus: background `--track`, border `--line-strong`, chevron `--ink`. Open: border `--line-strong`.
- Measured in headless Chromium on the production build, from the computed colours, dark / light:
  - Resting border against `--surface` 1.50 / 1.48. Hover, focus and open border against `--surface` 3.14 / 3.15; against the `--track` inside the row 2.62 / 2.68.
  - Hover background against `--surface` 1.20 / 1.18.
  - "ผลลัพธ์" 6.88 / 6.26, the path line 15.16 / 16.35, tool name and target on hover 12.64 / 13.89.
  - With `prefers-reduced-motion` there is no transition. No CSP violation.
- Tests: typecheck, lint and build pass; 690 tests pass. No test was added: jsdom does not compute these styles.

### Second step 9 follow-up: tool names and diffs
- Files, web: `src/components/tool-row.tsx`, `change-view.tsx`, `src/lib/tools.ts`, `src/lib/transcript.ts`, `src/styles.css`; tests `change-view` (new), `transcript`, `cards`.
- Files, other: app `src/sessions/messages.ts` and `test/session-messages.test.ts`; runner `test/contract.test.ts`; `docs/DESIGN.md`.
- Where a diff comes from, checked with the real CLI (new contract test):
  - Edit: `structuredPatch` of `tool_use_result`. Without a result (approval card, running, failed): `old_string` and `new_string`.
  - Write: `structuredPatch` when it overwrote a file. A created file has an empty patch and is shown from its input. An overwrite without a patch or old content looks like a new file, also on the approval card.
  - NotebookEdit: `old_source` against the new source.
  - MultiEdit: not in SDK 0.3.337. It is handled like Edit in case it comes back; only unit tests cover it.
  - No library was needed.
- App dropped `tool_use_result` above 32 KB, and it holds the whole old file. For edits it now drops only the file contents, so the patch of a large file is kept. Results stored before this stay as they are.
- Measured in headless Chromium on the production build, dark / light:
  - Tool name on `--surface` 6.58 / 5.05, on `--track` 5.49 / 5.76. Light uses `--accent-hover` there, `--accent` has 4.29.
  - `--ink` on the added line 11.02 / 13.04, on the removed line 11.64 / 12.63.
  - "+" on its line 6.48 / 3.35, "-" on its line 4.94 / 3.28. Light "+" is `--ok` with 15% `--ink`; plain `--ok` has 2.69, and 3.05 without any tint.
- Found in the browser and fixed: a copy lost the empty lines. A real copy and paste now gives the code with its empty lines and without signs or hunk headers.
- Decisions made on the way:
  - An open row has the `--track` background too; after 1b9daac it had only the border.
  - `ChangeView` is shared, so the approval card and the file list behind ⋯ show the same diff.
  - The name column is 136 px wide. Long names (`mcp__harness__spawn_worker`) are cut; the tooltip has the whole name.
- Tests: typecheck, lint, build and `docker compose build` pass; 707 tests pass, 34 of them contract tests.

### Step 10
- Files, runner: `start.sh`, `src/secrets.ts`, `src/claude-process.ts` (new); `src/index.ts`, `config.ts`, `handlers.ts`, `claude-cli.ts`, `query-options.ts`, `sessions.ts`, `Dockerfile`, `package.json`; tests `secrets.test.ts` (new), `contract`, `sessions`, `claude-cli`, `query-options`, `config`, `connection`.
- Files, docs: `docs/DESIGN.md` ("Secret ของ runner" is new; the env table, rows 2 and 17 of the SDK table, the threat table, the P1 and P5 prompts, known limits).
- Tests: typecheck, lint, build and `docker compose build runner` pass; 718 tests pass, 33 of them contract tests. Nothing has run with a real token.
- Second run of the `/proc` contract tests, on the host and in the runner image with the restrictions of compose.yaml:
  - No `/proc/*/environ` has either secret, in plan and gateway sessions. A control process that holds its value the old way is found, so the search works.
  - `npm test`, run without an approval, finds neither secret in the environment of the runner and of `claude`.
  - These are checks now, not measurements. With the protections taken out of `start.sh` they fail.
- Built images with compose.yaml, fake secrets and throwaway folders: the runner connects, health says `oauth_token`, `/proc/1/environ` has neither secret, and SIGTERM still ends the runner cleanly.
- Found on the way and closed in `start.sh`, because each gave the same secrets to the same programs (both tried, with fake values):
  - `SIGUSR1` opens Node's debugger in the runner. Now `--disable-sigusr1`.
  - A program can raise the core dump limit of another process and then crash it; the file holds its memory. Now `ulimit -c 0`, which Claude Code inherits.
- Decisions made on the way:
  - The token travels over a socket, not a pipe: a pipe could be opened through `/proc/<pid>/fd` until it is read.
  - The SDK does not read stderr of a process that it did not start, so the runner does, and session errors still end with it.
  - `pnpm dev` is not covered: it reads `.env`, which is on the disk anyway.
  - The old measurement of `cat` and Read on `/proc/<runner>/environ` is gone; the test that `/proc` is denied covers it.
- Known limits, in DESIGN.md too: session tokens of gateway sessions stay in `/proc`, memory is protected only by the kernel's `ptrace_scope`, and `docker compose exec runner` starts a process that has both secrets in its environment.
- The whole contract suite needs more than `pids_limit: 512` in the container, because it leaves its sessions open. With 512 one test fails, also on 679cbb7; with 2048 all pass.
- Options shown to the user for the reviewer's `Bash(npm test *)`. Code from the repository can no longer read the two secrets, but it still reads other sessions' transcripts and other workspaces, changes files and reaches the network, without a card:
  - A. `permission_mode: default` without the npm rule: every `npm test` shows a card (recommended, until the P5 sandbox).
  - B. Remove the rule and stay in `dontAsk`: the reviewer only reads, and another agent runs the tests.
  - C. Leave it, for trusted repositories only.

### Step 10, the reviewer's `npm test`
- Decided by the user: option A. The seeded reviewer is in `default` with only `Bash(git diff *)` allowed, so each `npm test` shows a card. To revisit at P3 (option B if the cards stall background reviews) and when the P5 sandbox works.
- Files: app `assets/agents/reviewer/AGENT.md`, `test/agents.test.ts`, `test/config-builder.test.ts`; runner `test/contract.test.ts`; `docs/DESIGN.md` (the agent table, "`npm test` ของ `reviewer`", the P3 and P5 prompts, known limits).
- The instructions of the reviewer changed too: they said that other commands are refused. Now it runs the tests once, and goes on without them if the run is denied.
- New contract test with the reviewer's real options: `git diff` and Read do not ask, `npm test` asks and does not run when denied.
- Seeding does not change existing files; the user edits `agents/reviewer/AGENT.md` on this machine.
- Tests: typecheck and lint pass; 719 tests pass, 34 of them contract tests.

### After step 10: age and refresh of the plan limits
- Asked for by the user: usage outside the harness did not show in the rail until the next `rate_limit_event`.
- Files, shared: `src/rpc/methods.ts` (`limits.check`). Runner: `src/limits.ts` (new), `src/handlers.ts`, `src/index.ts`; tests `limits` (new), `contract`, `connection`.
- Files, app: `src/services/limit-refresh.ts` (new), `src/routes/api.ts` (`POST /api/usage/refresh`), `src/context.ts`, `src/harness.ts`; tests `limit-refresh` (new), `helpers.ts`.
- Files, web: `src/components/rail-meters.tsx`, `meter.tsx`, `src/lib/use-now.ts` (new), `queries.ts`, `format.ts`, `error-text.ts`; test `status`. Docs: `docs/DESIGN.md` ("ความสดของ limit", the API and RPC tables, the P4 prompt, known limits).
- No migration: `plan_limits.updated_at` was stored and sent already.
- Contract test with the real CLI and the fake API: a refresh is exactly one `/v1/messages` call of about 2 KB on Haiku at effort low with the plan token and no tools; it leaves no files; a call refused with 429 still gives the limits.
- Decisions made on the way:
  - Dimmed means `--muted` instead of `--ink`, not opacity, so it stays readable. Calculated from the tokens, dark / light: text on `--rail` 7.36 / 5.57, bar on its track 4.60 / 4.23.
  - The time has a date when it is not from today.
  - The request is in the ledger without a task, and its login result counts for Claude health.
  - The runner gives up after 45 s.
- Not done: no look at it in a real browser (the script for that was refused by the permission check), and nothing has run against the real Anthropic API.
- Tests: typecheck, lint, build and `docker compose build` pass; 735 tests pass, 35 of them contract tests.
