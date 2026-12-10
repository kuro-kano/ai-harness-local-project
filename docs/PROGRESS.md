# Progress: Phase 2 (Planner and Plan card)

Branch: `phase-2` (from `main` at 20fa76d). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/pasted-content-id-039a-contin-modular-pine-of-2e208f67-7c04-437c-9f79-6845a3f3f734.md` (revised for the user's 7 review points, approved 2026-12-10).

## Phase 1

- Done: all steps, and the Definition of done a to i, run by the user (2026-12-08).
- After step 10, the age and refresh button of the plan limits in the rail: checked by the user in a browser with the real token, and it works (2026-12-10).
- The full Phase 1 log is in git: `git show 20fa76d:docs/PROGRESS.md`. The line above is the only thing it lacks.

## Steps

- [x] Step 0. Design doc and progress file
  - [x] Branch `phase-2` from `main`
  - [x] This checklist
  - [x] The plan's decisions in DESIGN.md, in Thai, plus the user's answer on session tokens
  - [x] The user's OK on the DESIGN.md diff (with four changes, see the log), then commit (DESIGN.md and this file)
- [x] Step 1. Structured output in the runner, checked with the real CLI
  - [x] `SessionConfig.outputFormat`, `planJsonSchema()` from `Plan` and from its P2 variant, a test that every object has `additionalProperties: false` and every field required
  - [x] `buildQueryOptions()` passes `outputFormat` on; the fake API answers through the structured-output tool
  - [x] Contract test for a Planner-shaped session: the 9 measurements in the plan (tools with `tools: []`, `tool_choice`/`output_config`/effort, the tool's permission, `structured_output`, an answer without the tool, Zod's `$schema`, the cached prefix on resume also after a kill, `maxItems: 0`, a resume without a transcript)
  - [x] Pick the P2 variant of the schema (`maxItems: 0`, or `mode` const `single` without `workers`) from the results: `maxItems: 0` (`SinglePlan`)
  - [x] New rows in DESIGN.md's SDK table (18 to 22)
  - [x] Stop point: not reached. The CLI sends no `tool_choice` and no `output_config.format` to Opus, and the tool works with `tools: []`
- [ ] Step 2. Contracts and migration 0002
  - [ ] Shared: `PlanQuestion.assumed` and `assumedOption()`; `PlannerState`, planner errors, API and DTO changes; `harness.message` origin `plan`; `taskLamp()` reads `plannerState`; `diffPlans()` and a line diff
  - [ ] App: migration `0002` (drizzle-kit) and `db/schema.ts`
  - [ ] Callers updated; New task sends `skipPlanner: true`; until step 4, `skipPlanner: false` gets 400 `planner_not_ready`
  - [ ] Decided by the user 2026-12-10: one shared helper makes the title from the request's first line, cut at 80 characters, for both paths (the skip path was 60). DESIGN.md "วางแผน" item 7 changes with it.
- [ ] Step 3. Planner input
  - [ ] `apps/app/assets/prompts/planner.md`, loaded at start-up
  - [ ] `apps/app/src/planner/input.ts`: `buildPlannerInput()` and the revision messages, as pure functions, with tests
- [ ] Step 4. PlannerService
  - [ ] `apps/app/src/planner/service.ts` and the traffic router for `planner-` ids, wired in `harness.ts` and `context.ts`
  - [ ] New task with the Planner (the title is the request's first line cut at 80 characters, then the latest plan's `title` while planning); events (ledger, plan limits, health, unexpected tools); parse, validate, store or retry once; failures
  - [ ] Idle timeout, reopening with resume (also after an auth mode change), replay from `planner_turns` when resume fails, hello reconciliation, the cap check before each draft, Stop task
  - [ ] The Planner token: set at start, cleared when the process ends and at hello; the gateway looks it up after sessions and refuses it unless the task is `planning`
  - [ ] A fresh Planner token, its hash stored before `session.start`, on every path that opens the process: first draft, revise after the idle timeout, Retry, the replay from `planner_turns`. A test for each.
  - [ ] `session-files.ts`: the Bash check refuses `/sessions/planner-<uuid>`
  - [ ] Tests with the fake runner, in both auth modes
  - [ ] **Phase 1 fix, its own commit** (decided by the user 2026-12-10), DESIGN.md "อายุของ token":
    - [ ] Clear a session's gateway token when its process ends, and at hello for a session the runner does not list.
    - [ ] The gateway accepts a session token only while its process is open and its status is `running`, `waiting` or `idle`; otherwise 403 `permission_error`. An unknown token stays 401. Both with `x-should-retry: false`.
    - [ ] Every path that opens a session's process again issues a fresh token and stores its hash before `session.start`: first start, a message after the idle timeout, Resume, the automatic resume after a limit reset, reopening after an auth mode change. A test for each, so that the first call after a resume is not refused.
    - [ ] A warning in the log for every 403 the gateway gives a known token (also the subscription-mode 403), with the session or task and the reason.
- [ ] Step 5. Revise, approve, cancel, retry
  - [ ] `apps/app/src/routes/plans.ts` and the task routes; `SessionManager.startMain(task, plan)` for Confirm and the skip path; `buildSnapshot()` overrides
  - [ ] Confirm and Cancel clear `tasks.planner_token_hash`
  - [ ] Confirm sets the task's title from the approved plan, including an inline edit of the title (not from whatever plan is latest)
  - [ ] Tests: revise with inline edits, approve with edits, `planner_busy` and `plan_superseded` for both, `plan_invalid`, Cancel during a draft with the late result dropped, the Planner token refused after Confirm and after Cancel, skip-Planner unchanged, the first message after a failed start
- [ ] Step 6. UI: New task and the Planner node
- [ ] Step 7. UI: Plan card
  - [ ] The title is editable inline (at most 60 characters), like the other fields
- [ ] Step 8. UI: plan history and diff
  - [ ] "ส่วนใหญ่อ่านจาก cache" above a 50% cache hit rate; the actual rate in a tooltip is optional
- [ ] Step 9. Final check
  - [ ] All checks and `docker compose build`
  - [ ] Headless Chromium on the production build with the fake API and the CSP
  - [ ] The Definition of done on the built images with the fake API, by a script
  - [ ] Final DESIGN.md touches; the run with a real token is the user's

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, this file is updated, and the step is committed on `phase-2` (only its files: never `.env`, never `agents/`, nothing pushed). A contract change updates its callers and test helpers in the same commit.

## Now

- In progress: none. Step 1 is done and committed.
- Next: step 2, contracts and migration 0002 (with the shared 80-character title helper).
- Open question for the user: set `ANTHROPIC_DEFAULT_HAIKU_MODEL=claude-haiku-5-5` for Claude sessions through the gateway (see step 1 in the log).

## Stop points

- Step 1: if the CLI's structured output disagrees with DESIGN.md in a way that blocks the Planner (forced `tool_choice` on Opus, or the tool does not work with `tools: []`), stop before going on.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.
- Any SDK upgrade: if the CLI in gateway mode requests a path outside the D3 allowlist (the contract test fails), stop and tell the user before choosing what to do. With 0.3.337 it does not.

## Notes for later phases

- P3: lift the P2 limits (workers in the Planner's schema, the input line "orchestration is not available yet", `maxWorkers`, Confirm with workers). Step 1's measurement says whether `workers.max_per_plan` can go into the schema.
- P3: a running Planner does not count toward `sessions.max_concurrent` (DESIGN.md "Planner", P3 prompt).
- P3 and again P5, the reviewer's `npm test`: revisit the approval on every run (DESIGN.md "`npm test` ของ `reviewer`" and both prompts).
- P4: the "average planner cost" hint in New task, from the Usage data.
- P5, `PreToolUse` hook: it allows only `/workspaces` and the session's own `/sessions/<session id>` (DESIGN.md, P5 prompt).
- P5, fork: the transcript has to be copied into the new session's folder first.
- P5, Bash isolation: the SDK's `sandbox` option was checked in the runner image and works there without forcing permission mode `default`. The measurements and open points are in DESIGN.md (P5 prompt, commit 1d58c39). Show the user the choices before building it.

## Log

### Step 0
- Files: `docs/DESIGN.md`, `docs/PROGRESS.md`.
- Tests: typecheck, lint and all 735 tests pass on `phase-2` before any code change (docs only in this step).
- Written into DESIGN.md, in Thai: the Plan type (`assumed`), how the SDK passes `outputFormat` (not measured yet), single plans until P3, the checks after a plan; "วางแผน" and a new "Planner" section (where it runs, config, revise and resume, states, Confirm, Cancel, Stop, sessions at once, both auth modes, caps); the failure table; the lamp table; the Plan card; New task and the Task view; the data model, the API and RPC tables; "อายุของ token" in "Model Gateway"; the defaults table; "not in P2"; the P2 and P3 prompts; the Planner prompt (one rule about `assumed`, and its path); known limits.
- Decided by the user with the approval: clear session gateway tokens when a session ends, and the gateway refuses a session token unless that session is running. Step 4, its own commit, a Phase 1 fix.
- Decisions made on the way, confirmed by the user with changes (2026-12-10):
  - "Running" for a session token means its process is open and its status is `running`, `waiting` or `idle` (the token is cleared when the process ends). Status `running` alone could also refuse calls Claude Code makes while a card waits or between turns. Changed by the user: every path that opens a process again must issue a fresh token and store its hash, with a test for each path.
  - A refusal because of the token is 403 `permission_error` (401 when the token is unknown, as today), both with `x-should-retry: false`. Added by the user: a warning in the log for every 403 to a known token.
  - The task's title: the request's first line until the first plan arrives, then the latest plan's `title` while planning. Changed by the user: the first line is cut at 80 characters, and at Confirm the title comes from the approved plan, including an inline edit of the title, so the title is editable in the card. The skip path keeps its 60 characters from P1.
  - "ส่วนใหญ่อ่านจาก cache" in the plan history means a cache hit rate above 50%. The user added: the actual rate in a tooltip is optional.
- The Phase 1 log is no longer in this file; it is in git (see "Phase 1" above).

### Step 1
- Files, shared: `src/session-config.ts` (`OutputFormat`, `SessionConfig.outputFormat`), `src/plan.ts` (`SinglePlan`, `planJsonSchema()`); tests `plan.test.ts`, `schemas.test.ts`.
- Files, runner: `src/query-options.ts`; tests `query-options.test.ts`, `contract.test.ts` (a new "the Planner: structured output" block, 6 tests), `fake-anthropic.ts` (the recorded request type, and how StructuredOutput is answered).
- Files, docs: `docs/DESIGN.md` ("Plan", "Planner", rows 18 to 22 of the SDK table, known limits).
- Tests: typecheck and lint pass; 747 tests pass, 41 of them contract tests. Nothing has run against the real Anthropic API.
- Measured with the bundled CLI 2.1.337 and the fake API (all in DESIGN.md):
  1. Tools with `tools: []`: `system/init` lists only `StructuredOutput`. The request has `StructuredOutput` (a plain tool, no `strict`, our schema unchanged) and `DeferredToolPlaceholder` with `defer_loading`.
  2. No `tool_choice`; `output_config` is `{ effort: "xhigh" }` without `format`; `thinking` is adaptive. So nothing forces a tool choice on Opus: the stop point was not reached.
  3. `StructuredOutput` never reaches `canUseTool`, in `dontAsk` and in `default`. The Planner uses `dontAsk` with `allowedTools: []`.
  4. A valid answer ends the turn at once with `result.structured_output`: one API call per draft.
  5. An answer without the tool gets one `[structured-output-enforce]` message; then the turn ends `success` without `structured_output` (3 calls with `maxTurns: 3`).
  6. Zod's default `$schema` (draft 2020-12) stops Claude Code at start ("--json-schema is not a valid JSON Schema"); draft-07 works. `planJsonSchema()` is draft-07 without `$schema`, and `SessionConfig` refuses a `$schema`.
  7. A revision repeats the tools, the system prompt and every block of the first request, in the same process, after a resume, and after the runner and Claude Code were killed. Only the billing header block (a new prompt id each request) differs.
  8. `maxItems: 0` reaches the model unchanged, and Claude Code refuses an answer with a worker by itself ("/workers: must NOT have more than 0 items"). So the P2 variant is `maxItems: 0`, and P3 can put `workers.max_per_plan` into the schema the same way.
  9. A resume without a transcript: start and send succeed, then `result` `error_during_execution` with `num_turns` 0 and `errors` "No conversation found with session ID: <id>", then `session.ended` reason `error`. Step 4 detects it from this.
- Found on the way, for the user: Claude Code sends a title call with `output_config.format` and the newest user message, on the first and second messages of a new SDK session (none after a resume). With `auth: plan` it runs on Haiku; with `auth: gateway` it runs on the session's own model (Opus for the Planner), unless `ANTHROPIC_DEFAULT_HAIKU_MODEL` is set (checked by hand: then Haiku). In api_key mode that sends the Planner's whole input (about 8K tokens) to Opus a second time, about $0.03 per new task. It affects every gateway session since P1. Not changed; DESIGN.md lists it as a known limit until the user decides.
- Decisions made on the way:
  - The P2 variant keeps `mode` as an enum: a plan with `mode: "orchestrated"` and no workers is caught by `validatePlan()` and goes back once, as the plan says.
  - The fake API needed no new behaviour: `CALL {"name":"StructuredOutput",…}` answers through the tool like any other.
