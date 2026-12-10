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
- [ ] Step 1. Structured output in the runner, checked with the real CLI
  - [ ] `SessionConfig.outputFormat`, `planJsonSchema()` from `Plan` and from its P2 variant, a test that every object has `additionalProperties: false` and every field required
  - [ ] `buildQueryOptions()` passes `outputFormat` on; the fake API answers through the structured-output tool
  - [ ] Contract test for a Planner-shaped session: the 9 measurements in the plan (tools with `tools: []`, `tool_choice`/`output_config`/effort, the tool's permission, `structured_output`, an answer without the tool, Zod's `$schema`, the cached prefix on resume also after a kill, `maxItems: 0`, a resume without a transcript)
  - [ ] Pick the P2 variant of the schema (`maxItems: 0`, or `mode` const `single` without `workers`) from the results
  - [ ] New rows in DESIGN.md's SDK table
  - [ ] Stop point: if the CLI forces `tool_choice` on Opus, or the tool cannot work with `tools: []`, stop and tell the user
- [ ] Step 2. Contracts and migration 0002
  - [ ] Shared: `PlanQuestion.assumed` and `assumedOption()`; `PlannerState`, planner errors, API and DTO changes; `harness.message` origin `plan`; `taskLamp()` reads `plannerState`; `diffPlans()` and a line diff
  - [ ] App: migration `0002` (drizzle-kit) and `db/schema.ts`
  - [ ] Callers updated; New task sends `skipPlanner: true`; until step 4, `skipPlanner: false` gets 400 `planner_not_ready`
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

- In progress: none. Step 0 is done and committed.
- Next: step 1, structured output in the runner, checked with the real CLI (a stop point).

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
