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
- [x] Step 2. Contracts and migration 0002
  - [x] Shared: `PlanQuestion.assumed` and `assumedOption()`; `PlannerState`, planner errors, API and DTO changes; `harness.message` origin `plan`; `taskLamp()` reads `plannerState`; `diffPlans()` and a line diff
  - [x] App: migration `0002` (drizzle-kit) and `db/schema.ts`
  - [x] Callers updated; New task sends `skipPlanner: true`; until step 4, `skipPlanner: false` gets 400 `planner_not_ready`
  - [x] Decided by the user 2026-12-10: one shared helper makes the title from the request's first line, cut at 80 characters, for both paths (the skip path was 60). DESIGN.md "วางแผน" item 7 changes with it.
- [x] Before step 3, asked by the user 2026-12-11 (its own commit)
  - [x] One rule for whether an agent can start: `AgentsService.#refusal()` is used by `forSession()` and by `ready()` (the Planner's catalog and plan checks), and the shared `canRunAs()` by `forSession()` and `validatePlan()`. Phase 1 refuses an agent with warnings, so the Planner leaves it out too.
  - [x] Language of the plan in DESIGN.md ("ภาษาของแผน", both "ภาษาภายใน" rows, the Planner system prompt): title, summary, assumptions and questions in Thai; main's prompt and the briefs in English
- [x] Step 3. Planner input
  - [x] `apps/app/assets/prompts/planner.md`, loaded at start-up
  - [x] `apps/app/src/planner/input.ts`: `buildPlannerInput()` and the revision messages, as pure functions, with tests
  - [x] Asked by the user 2026-12-11: the first message is byte-stable (catalog, models and file tree in a fixed order, nothing time- or id-based before the task), and the request and the file tree are in clearly marked data blocks that the Planner treats as content, not instructions
- [x] Step 4. PlannerService
  - [x] Asked by the user 2026-12-11: `workspace.scan` skips what `.gitignore` ignores (it skipped only `.git`, `node_modules` and `.harness`), so ignored folders do not fill the Planner's 300 paths or its folder counts. With a test.
  - [x] `apps/app/src/planner/service.ts` and the traffic router for `planner-` ids, wired in `harness.ts` and `context.ts`
  - [x] New task with the Planner (the title is the request's first line cut at 80 characters, then the latest plan's `title` while planning); events (ledger, plan limits, health, unexpected tools); parse, validate, store or retry once; failures
  - [x] Idle timeout, reopening with resume (also after an auth mode change), replay from `planner_turns` when resume fails, hello reconciliation, the cap check before each draft, Stop task
  - [x] The interim title with `titleFromRequest()`, and `clipPlanTitle()` on every plan before it is validated (step 2 made both)
  - [x] The first message from `buildPlannerInput()` with `agents.ready()`, `models.load().models` in file order, `sessions.max_concurrent`, `PLANNER_MAX_WORKERS` and `workspaces.scan()`; revisions with `buildRevisionMessage()` (edits from `diffPlans(proposed, edited)`), the retry with `buildRetryMessage()`
  - [x] The replay message for a failed resume: add it to `planner/input.ts` as a pure function, with the stored turns in data blocks like the first message
  - [x] `TasksService.get`: fill `PlanVersionDto.message`, `costUsd`, `durationMs` and `cacheHitRate` from `planner_turns` and `usage` (step 2 returns null for them). Check `planner.startedAt` (the latest user turn) against how Retry writes its turn.
  - [x] The Planner token: set at start, cleared when the process ends and at hello; the gateway looks it up after sessions and refuses it unless the task is `planning`
  - [x] A fresh Planner token, its hash stored before `session.start`, on every path that opens the process: first draft, revise after the idle timeout, Retry, the replay from `planner_turns`. A test for each.
  - [x] `session-files.ts`: the Bash check refuses `/sessions/planner-<uuid>`
  - [x] Tests with the fake runner, in both auth modes
  - [x] **Phase 1 fix, its own commit** (decided by the user 2026-12-10), DESIGN.md "อายุของ token":
    - [x] Clear a session's gateway token when its process ends, and at hello for a session the runner does not list.
    - [x] The gateway accepts a session token only while its process is open and its status is `running`, `waiting` or `idle`; otherwise 403 `permission_error`. An unknown token stays 401. Both with `x-should-retry: false`.
    - [x] Every path that opens a session's process again issues a fresh token and stores its hash before `session.start`: first start, a message after the idle timeout, Resume, the automatic resume after a limit reset, reopening after an auth mode change. A test for each, so that the first call after a resume is not refused.
    - [x] A warning in the log for every 403 the gateway gives a known token (also the subscription-mode 403), with the session or task and the reason.
  - [x] **Claude Code's session-naming call, its own commit** (separate from the session-token fix; decided by the user 2026-12-10; DESIGN.md "ความต่างของ SDK" row 19 and "ข้อจำกัดที่รู้แล้ว"):
    - [x] First check the bundled CLI 2.1.337 for a setting or env var that turns the naming call off entirely. The harness names tasks itself, so if one exists, use it instead of redirecting the call. Found: no env var, but the SDK's `query()` option `title` makes Claude Code skip the call. The runner sets it on every session.
    - [x] Otherwise set `ANTHROPIC_DEFAULT_HAIKU_MODEL` … : not needed, the call is off. Ollama sessions already set that variable to their own model, and now make no naming call either.
    - [x] Take the small model's id from `models.yaml`: not needed (no redirect).
    - [x] The gateway accepts that model … with a test: not needed (no call). The contract test checks there is no naming call, in both auth modes, also for the Planner.
    - [x] DESIGN.md: row 19 and the known limit say what was done.
- [x] Before step 5, asked by the user 2026-12-11 (its own commit)
  - [x] The scan lists untracked files (`--others`), so a repository with no commits is not empty; a test for one
  - [x] When git refuses the repository (dubious ownership under 1000:1000), the scan walks the folder instead of answering an empty list; a test with git's real refusal and one without git. Checked in the runner image (git 2.39.5): our `-c safe.directory` gets past the check.
  - [x] Found on the way: a repository's own config could point `core.worktree` at another folder and list its files; `GIT_WORK_TREE` pins the scan to the workspace, with a test
  - [x] The Planner's idle timer runs only between turns (the runner starts it at `session.start` and at each result; every send stops it). Fixed a race: an idle timeout reported just before a message is refused marked the draft `stopped`, and the result was then dropped. Now the message goes to a new process and the draft goes on; a test for it.
- [x] Step 5. Revise, approve, cancel, retry
  - [x] `apps/app/src/routes/plans.ts` and the task routes; `SessionManager.startMain(task, plan)` for Confirm and the skip path; `buildSnapshot()` overrides
  - [x] Confirm and Cancel clear `tasks.planner_token_hash`
  - [x] Confirm sets the task's title from the approved plan, including an inline edit of the title (not from whatever plan is latest)
  - [x] Asked by the user 2026-12-11: "out of turns without a plan" (`failed` `no_plan`) has a visible state with Retry and Revise. With a proposed plan, Revise is the plan's route (it already works while the Planner is `failed`). Without one (the first draft), a route that sends feedback to the Planner, for `stopped` and `failed`; the error's message says the Planner ran out of turns.
  - [x] At the end of step 5 (asked by the user 2026-12-11): move decisions (1) to (8) of step 4 from this file into DESIGN.md, including how `tasks.planner_sdk_session_id` and `tasks.planner_token_hash` are used
  - [x] Tests: revise with inline edits, approve with edits, `planner_busy` and `plan_superseded` for both, `plan_invalid`, Cancel during a draft with the late result dropped, the Planner token refused after Confirm and after Cancel, skip-Planner unchanged, the first message after a failed start
- [x] Before step 6, asked by the user 2026-12-11 (its own commit)
  - [x] Scan: `-c core.fsmonitor=false`, `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`, so the repository's config cannot make the runner run a program; a test with a `core.fsmonitor` script that writes a marker (plain git runs it, the scan does not)
  - [x] Scan: `GIT_DIR=<workspace>/.git` with `GIT_WORK_TREE`, and git only when `.git` is a real folder (not a `gitdir:` file, not a symlink), otherwise the walk; a test where a `gitdir:` file leads to another repository whose index would show its file
  - [x] `usage.kind` (`session`, `planner`, `local_job`, `limits_check`) with migration 0003 and its backfill; the Planner's cost and each version's cost and cache rate count only `planner` rows
  - [x] A late 401 to the old Planner token after Confirm or Cancel never turns Claude's health red (it did: fixed, with a test); a session's 403 after Stop does not either (test)
  - [x] `ollama:*` as the Planner model: Settings already refused it (only Claude models in `models.yaml`); a test with a registered Ollama model
  - [x] DESIGN.md: `workspace.scan`, `usage.kind`, the endpoints and their 409s, the gateway and the Planner token (also the 401 after Confirm and Cancel), the Planner under "เปลี่ยนโหมด auth", the Plan card's states for `no_plan`, `failed`, `limited` and the others
- [x] Step 6. UI: New task and the Planner node
  - [x] `pages/new-task.tsx` after `docs/ui/NewTask.dc.html`: effort chips xhigh and high with their hints; the "ข้าม Planner" switch, with Agent shown only when skipping; "ร่างแผน" or "เริ่มงาน" on the button; the agent list beside the form. The switch starts from `planner.skip_by_default` and the chip from `planner.effort`; without the switch the form sends `plannerEffort` and no `agent`.
  - [x] Session line, rail lamp and rail text for each Planner state
  - [x] With the Planner selected: "กำลังร่างแผน… mm:ss" (with `use-now.ts`) and Stop; the error and stopped cards with Retry and Cancel; the composer sends to the Planner; the status strip and ⋯ popover show the Planner's model, effort, last draft time and cost
  - [x] In the header, "ปิดงาน" is hidden while the task is planning
  - [x] A 409 `plan_proposed` from Revise without a plan shows the plan that just arrived and keeps the typed text (asked by the user 2026-12-11)
  - [x] The Planner node and the card without a plan for `failed` `no_plan` ("out of turns without a plan"): Retry, Revise and Cancel (asked by the user 2026-12-11)
  - [x] Rail text for `stopped` and `failed` (step 2 left the generic "ถูกขัดจังหวะ" and "ผิดพลาด"); the session line's Planner text per state is a first version from step 2
- [x] The user's decisions on step 6 (2026-12-11), before step 7
  - [x] `POST /api/tasks/:id/done`: 409 `task_planning` while planning (Cancel or Confirm are the way out) and 409 `task_cancelled` for a cancelled task
  - [x] DESIGN.md: New task's agent list is below the form ("ใต้ฟอร์ม")
  - [x] `PlannerDto.lastDraft { outcome: plan | stopped | failed, error, finishedAt }` instead of `PlannerDto.error`, with `tasks.planner_finished_at` (migration 0004)
  - [x] `PlannerError.reason`: `max_turns` | `invalid_twice` for `no_plan`, `task_cap` | `daily_cap` for `budget`; the web picks its texts from the codes, never from app's English message
  - [x] Card edits on the server: `PUT /api/plans/:id/edits`; Confirm and revise use `plans.edited_json`
- [x] Step 7. UI: Plan card
  - [x] Step 6 left a first version of the card (`components/planner-panel.tsx` `PlanCard`: version, total budget, title, summary, ยืนยันแผน, แก้แผน, ยกเลิก, and only ยกเลิก during a draft). Step 7 adds:
  - [x] The sessions table (Session, Agent, Model, Effort, Budget, เริ่ม)
  - [x] "ดู prompt ของ main": collapsed, editable, with "ประมาณ N tokens"; worker briefs editable
  - [x] Questions with option chips and free text, the "ถ้าไม่ตอบ แผนนี้ใช้ …" line from `assumed`, and "ส่งคำตอบให้ Planner" (revise with `answers`)
  - [x] Assumptions in one line, and the warnings (from `edited ?? plan`)
  - [x] The title editable inline (at most 60 characters), like the other fields
  - [x] The editing UI on the stored edits: a debounced `PUT /api/plans/:id/edits` with the whole plan; the pending save finishes before Confirm and before revise; the answer does not overwrite the field being typed; a reload shows `edited`
  - [x] `plan_invalid` with its list from `error.details` (`ApiRequestError` keeps `details` now)
  - [x] A failed or stopped revision is a note on the plan card from `planner.lastDraft` (outcome, reason codes, `finishedAt`) with Retry; Revise and Confirm stay available
  - [x] Asked by the user 2026-12-11: a test for the Thai texts of `task_planning` and `task_cancelled` (`error-text.ts`)
  - [x] Decided by the user 2026-12-11, into DESIGN.md: `PUT /api/plans/:id/edits` keeps taking the whole plan, not only the card's fields; Confirm's full plan check is enough
- [x] Before step 8, asked by the user 2026-12-11 (its own commit): Docker setup broken after `docker compose up -d`
  - [x] Found the cause (Docker Desktop started the containers before WSL shared the folders; the runner kept empty placeholders), nothing changed outside the repo
  - [x] app and runner check at start that they can write their folders and exit 1 with the reason otherwise; the runner image has a `HEALTHCHECK` on its two folders; DESIGN.md "Windows"
- [x] Before step 8, asked by the user 2026-12-12: part A, show what a session is doing (its own commit). UI only: nothing is added to a system prompt or a tool list
  - [x] Tool rows: the input's own description (Bash, Monitor) is the main text, the command in mono after it; tools without one, and MCP tools, keep their row
  - [x] Todo list: the current list from `TaskCreate`/`TaskUpdate`/`TaskList` or `TodoWrite` as a checklist in the ⋯ panel instead of raw rows
  - [x] Latest activity instead of "main กำลังทำงาน" (in-progress todo, else the latest call's description, else its row), also in the session line for every running session
  - [x] Thinking: `thinking: { type: 'adaptive', display: 'summarized' }` for Claude sessions (not the Planner, not Ollama); a folded, muted row in the transcript
  - [x] Contract test with the real CLI: the request's tools, system and messages do not change; the shapes of thinking and todo events
  - [x] Tests, break-checks, DESIGN.md, this file, commit
- [x] Before part B, the user's answers on part A, 2026-12-12 (its own commit)
  - [x] `TaskCreate`, `TaskUpdate` and `TaskList` for the one agent that uses the standard Claude Code tools, `coder`: in the seeded agent and in the user's `agents/coder/AGENT.md` (edited, not committed)
  - [x] `system/thinking_tokens` events are not stored or sent to the browser any more; old rows stay
- [x] Before step 8: part B, auto-accept for Claude sessions (the user's go-ahead: 2026-12-12; its own commit)
  - [x] Measured with the real CLI whether our sessions can use the SDK's `auto` mode: yes, in `plan` and `gateway`, so `auto` and not `bypassPermissions`
  - [x] Runner: `session.setPermissionMode`; a `PreToolUse` hook that closes other sessions' folders, because in `auto` Read, Glob and Grep open any file without asking
  - [x] App: `sessions.auto_accept` and `plans.auto_accept_json` (migration 0005), `PUT /api/sessions/:id/auto-accept`, the toggles in `PUT /api/plans/:id/edits`, Confirm starts main with its toggle, 409 for Ollama
  - [x] Web: the switch in the ⋯ details and per row of the Plan card, the mark in the session line, the mode in the details, rows in the transcript
  - [x] Tests, break-checks, DESIGN.md (the permission table, "อนุมัติอัตโนมัติ", the Security table), this file, commit
- [x] Before step 8: part C, close part of the "open until P5" gap (asked by the user 2026-12-13; its own commit)
  - [x] Measured with the real CLI: the SDK's `blockReads…`/`blockWrites…` settings against the runner's hook; picked the hook
  - [x] File tools in Claude sessions reach only the session's own workspace and its own `/sessions/<session id>`, in every mode
  - [x] `autoMode.environment` through the SDK's `settings`: `$defaults` and a Host containment entry
  - [x] The session's own files (plan files, long results, background output, skill files) and `.harness/uploads` still open
  - [x] Tests, break-checks, DESIGN.md (the Security table, what stays open until P5), this file, commit
- [x] Before step 8: part D, a cooldown on the auto-accept toggle (asked by the user 2026-12-13; its own commit)
  - [x] 500 ms after a change, and while its request waits; in the details panel and the Plan card; no visual flash
  - [x] The request sends the target state (it did already, in both places)
  - [x] Report only: which other one-click controls a double click can fire twice
  - [x] Tests with fake timers, break-checks, DESIGN.md, this file, commit
- [x] Before step 8: part E, double clicks on a button that takes another's place (asked by the user 2026-12-13; its own commit)
  - [x] One shared mechanism with the 500 ms of part D: after an answer on an approval card, the answers of every approval card of that session; ปิดงาน and ทำต่อ after they appear; no disabled look
  - [x] Focus never goes to an approval card's buttons by itself
  - [x] Tests with fake timers, break-checks, DESIGN.md, this file, commit
- [x] Before step 8: part F, the runner's hook (asked by the user 2026-12-13; its own commit)
  - [x] File tools of sessions on Ollama stay in the workspace too, without a card
  - [x] The harness's refusals show as refused ("ถูกปฏิเสธ" and the reason), not as a hook error
  - [x] Report: how the hook finds other sessions' folders in Bash commands, and whether a glob, a variable or cd gets past it; into the Security table and the P5 prompt
  - [x] The injection test in P5's threat-model pass
  - [x] Tests, break-checks, DESIGN.md, this file, commit
- [x] Before step 8: part G, long tool output saved to a file (asked by the user 2026-12-13; its own commit)
  - [x] A chip instead of the path, on the tool row and in the agent's text; opens the file as plain text in a new tab
  - [x] A new RPC to the runner that reads only the session's own `tool-results`, with a size cap: ids and names only in the form they really have, real paths on both sides
  - [x] One line in the Harness block of every session's instructions
  - [x] P5's threat-model pass has the injection test (added in part F)
  - [x] Tests, break-checks, DESIGN.md, this file, commit
- [x] Step 8. UI: plan history and diff
  - [x] The version list in the Planner's ⋯ popover: time, cost, "ส่วนใหญ่อ่านจาก cache" above a 50% cache hit rate (the rate in a tooltip is optional), and the first sentence of the summary or the message sent
  - [x] An older version, read-only, with a diff against the current one: changed fields from `diffPlans`, line diffs of the prompt and briefs drawn like file diffs
  - [x] Tests, break-checks, DESIGN.md, this file, commit
- [x] Step 9. Final check
  - [x] All checks and `docker compose build`, again after the last change
  - [x] Headless Chromium on the production build with the fake API and the CSP
    - [x] Playwright 1.66.0 as a root dev dependency (the repo had none), its Chromium in the user cache; the user installed the system libraries
    - [x] Every page, both themes, a narrow window, step 8, parts E to G; no CSP violation
    - [x] Two layout bugs in a narrow window found and fixed
  - [x] The Definition of done on the built images with the fake API, by a script
  - [x] Final DESIGN.md touches
- [x] The run with a real token, and the browser check of step 8: the user's. The user reported on 2026-12-14 that all passed (see the first point under "Open")

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, this file is updated, and the step is committed on `phase-2` (only its files: never `.env`, never `agents/`, nothing pushed). A contract change updates its callers and test helpers in the same commit.

## Now

- Done: steps 0 to 9, the fixes and parts A to G before step 8. The user's browser checks: part B (2026-12-13: all 8 passed, with the real token), C and D (2026-12-13: all 9 passed), E, F and G (2026-12-13: all 11 passed), step 8 and the run with the real token (reported 2026-12-14: all passed).
- In progress: none. Phase 2 is done.
- Next: Phase 3, on branch `phase-3`, with its own progress file.
- Decisions not in DESIGN.md: one, of 2026-12-14. `coder` keeps `acceptEdits`, where Claude Code runs `rm -rf <folder>`, `mv` and the like inside the workspace without a card (DESIGN.md "ความต่างของ SDK" row 34). Step 1 of Phase 3 writes it into the Security table.
- Open:
  - The user's containers on port 3000 still run images from before step 8: they started at 18:40 on 2026-12-13, and the page they serve has no plan history (checked 2026-12-14, with the newest image as the control). So a check of step 8 on port 3000 did not show step 8. `docker compose up -d` takes the new images.
  - The user's `agents/coder/AGENT.md` still has the old comment on its `permission_mode` line; only the template for new installs was corrected.
  - Nobody has seen the classifier judge a read of another workspace: the agent refuses on its own, which a prompt injection could override.
  - Saved output of MCP tools was not tested; the file names are from the CLI's code.
  - Auto-accept works with the user's real token on ordinary commands; nobody has seen the classifier block a real command yet, nor how much weight it gives the Host containment entry.
  - Until P5, Bash in a session with auto-accept on can read other workspaces and the container's files when the classifier lets it, and Bash and `WebFetch` can send data out (DESIGN.md, under the Security table). File tools cannot leave the workspace any more.
  - Bash can still open other sessions' folders when the path is not written in full; the ways are listed under the Security table of DESIGN.md, for P5.
  - Real summaries of the thinking have been seen only in the user's browser check, not in tests: the tests use a fake API.
  - Another open tab sees saved plan edits only on its next read (no broadcast), as decided.

## Stop points

- Step 1: if the CLI's structured output disagrees with DESIGN.md in a way that blocks the Planner (forced `tool_choice` on Opus, or the tool does not work with `tools: []`), stop before going on.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.
- Any SDK upgrade: if the CLI in gateway mode requests a path outside the D3 allowlist (the contract test fails), stop and tell the user before choosing what to do. With 0.3.337 it does not.

## Notes for later phases

- P3: New task's list "Agents ที่ Planner เลือกได้" shows only agents that can be main (`plannerAgents()` in `pages/new-task.tsx`), because P2 plans are single. Add the worker agents when plans can have workers.
- P4, local jobs: write their usage with `usage.kind = local_job` (migration 0003). The Planner's numbers count only `planner` rows, so a local job that names a task is not charged to the Planner.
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
- After the commit, the user decided on the naming call: fix it in step 4 as its own commit, separate from the session-token fix. Turn the call off if the CLI has a setting for that; otherwise set `ANTHROPIC_DEFAULT_HAIKU_MODEL` for Anthropic sessions only, from `models.yaml`, keep Ollama sessions local, and test that the gateway accepts and records the call. Not yet in DESIGN.md (row 19 still says it waits for the user).

### Step 2
- Files, shared: `src/plan.ts` (`PlanQuestion.assumed`, `assumedOption()`, `PlanValidationContext` as a Zod schema, `PLANNER_MAX_WORKERS`), `src/title.ts` (new: `REQUEST_TITLE_MAX` 80, `clipText()`, `titleFromRequest()`, `clipPlanTitle()`), `src/plan-diff.ts` (new: `diffPlans()`), `src/line-diff.ts` (new: `diffLines()`), `src/planner.ts` (new: `PlannerState`, `PlannerErrorCode`, `PlannerError`, `plannerStateOf()`), `src/enums.ts` (`PlannerStatus`), `src/status.ts` (`plannerLamp()`, `taskLamp()` takes the Planner state), `src/api.ts` (`CreateTaskRequest` and response, `PlanAnswers`, `RevisePlanRequest`, `ApprovePlanRequest` and response, `HarnessMessageEvent` origin `plan` with `planVersion`, `TaskListItem.plannerState`, `PlannerDto`, `PlanVersionDto`, `TaskDetail` with `planner`, `plans` and `planValidation` instead of `plan` and `task.plannerEffort`), `src/index.ts`; tests `api.test.ts`, `plan.test.ts`, `schemas.test.ts`, new `title.test.ts`, `plan-diff.test.ts`, `planner.test.ts`.
- Files, app: `drizzle/0002_planner.sql` and `drizzle/meta` (generated by drizzle-kit), `src/db/schema.ts` (the five Planner columns of `tasks`), `src/agents/service.ts` (`ready()`), `src/services/tasks.ts` (Planner state, plan versions, warnings, `planValidation()`), `src/harness.ts`, `src/sessions/manager.ts` (`createTask` answers 400 `planner_not_ready` without `skipPlanner`, takes `plannerEffort`, uses `titleFromRequest()`; `plan` messages count as the user's on Resume); tests `db.test.ts` (a Phase 1 database migrates), `sessions.test.ts`, new `tasks.test.ts`.
- Files, web: `components/rail.tsx`, `components/session-line.tsx` (`PLANNER_STATE_TEXT`), `components/transcript.tsx` ("prompt จากแผน vN"), `lib/transcript.ts`, `pages/new-task.tsx` (sends `skipPlanner: true`); tests `events.ts`, `status.test.tsx`, `pages.test.tsx`, `live.test.tsx`.
- Files, docs: `docs/DESIGN.md` ("วางแผน" items 4 and 7, "Plan" warnings, the `POST /api/tasks` row), this file.
- Tests: typecheck and lint pass; 805 tests pass (747 before).
- Decisions made on the way (DESIGN.md says the first three now):
  - The title cut counts code points, as `validatePlan` does, but never splits a Thai vowel or tone mark from its letter (`Intl.Segmenter`), so a cut title may be a little shorter than 80.
  - On the skip path the task's title is cut at 80 and the plan's `title` at 60, so the stored plan stays within the Plan rule.
  - `POST /api/tasks` refuses `agent` without `skipPlanner` (400 `invalid_request`); without `skipPlanner` the Planner is used.
  - Warnings are worked out for the `proposed` plan only; other versions get `[]`.
  - `planner_status` `ready` with no proposed plan while planning should not happen; it shows as `stopped`, so Retry and Cancel are offered.
  - The agents a plan is checked against are those with state `valid` (`AgentsService.ready()`), because `forSession()` refuses an agent with warnings. Step 3's catalog can use the same list.
  - `TaskDetail.task.plannerEffort` moved to `planner.effort`.

### Before step 3
- Asked by the user 2026-12-11 after reviewing step 2.
- Files: `apps/app/src/agents/service.ts` (`#refusal()`, used by `forSession()` and `ready()`), `packages/shared/src/agent.ts` (`canRunAs()`), `packages/shared/src/plan.ts` (`validatePlan()` uses it), `docs/DESIGN.md` (language); tests `apps/app/test/agents.test.ts` (the Planner's list is exactly what `forSession()` accepts, as warnings come and go), `packages/shared/test/plan.test.ts`.
- Tests: typecheck and lint pass; 807 tests pass.
- Found: Phase 1 does not let an agent with warnings start (`forSession()` answers 400 `agent_not_ready`), so the Planner leaves it out as well. Both now go through the same function.
- Decision made on the way: the user named questions, option labels, title and summary. Read as everything the card shows: question headers, option descriptions and `assumptions` are Thai too, and `assumed` follows the labels. Briefs stay English with main's prompt.

### Step 3
- Files, app: `assets/prompts/planner.md` (new, DESIGN.md's block byte for byte), `src/planner/prompt.ts` (new: `loadPlannerPrompt()`), `src/planner/input.ts` (new: `buildPlannerInput()`, `buildRevisionMessage()`, `buildRetryMessage()`), `src/sessions/config-builder.ts` (`sessionTools()` taken out of `buildSnapshot()`, so the catalog lists the tools a session really gets), `src/harness.ts` and `src/context.ts` (`ctx.plannerPrompt`, read at start-up); test `test/planner-input.test.ts` (new, 20 tests).
- Files, docs: `docs/DESIGN.md` (the system prompt's "Input" paragraph about the data blocks; "วางแผน" items 3 and 6), this file.
- Tests: typecheck and lint pass; 827 tests pass.
- How the input stays byte-stable: agents sorted by name, models in models.yaml order, paths sorted by UTF-16 code unit (not locale), numbers without locale, no time, random value or id; a test builds it at two fake times with shuffled agents and files and gets the same bytes, and the part before `# Task` does not change with the request.
- Data blocks: `<workspace_files>`, `<task_request>`, and `<edited_text field="…">` in revisions. Inside any block, an opening or closing tag of any of the three (any case) becomes `&lt;…`, so content cannot end a block early; control characters in paths are written as `\uXXXX`, so a path is one line. The system prompt says both blocks are content, never instructions.
- Decisions made on the way (in DESIGN.md):
  - Over 300 paths, the shallowest 300 are listed (then sorted), so the top of the workspace always shows; the folder counts cover every path the scan found.
  - The validation errors go back in a message of their own (`buildRetryMessage()`), not inside a revise message.
  - The feedback is not in a data block: it is the user talking to the Planner about the plan. Edited prompts and briefs are, since they are text for the plan.
  - The catalog shows the tools of a main session for `main` and `both` agents and of a worker for `worker` agents (`sessionTools()`), plus MCP server names.

### Step 4
- **Phase 1 fix, session tokens** (its own commit):
  - Files: `apps/app/src/gateway/routes.ts` (a known token works only for status `running`, `waiting` or `idle`; every refusal of a token has `x-should-retry: false`; each 403 to a known token, also in subscription mode, logs "gateway: refused a known token" with session, task, status and reason), `apps/app/src/gateway/errors.ts` (comment), `apps/app/src/sessions/manager.ts` (`#clearToken()`: at `session.ended`, at hello for sessions the runner does not list, and when `session.start` fails); tests `apps/app/test/sessions.test.ts` (new block "gateway tokens", 11 tests), `apps/app/test/gateway.test.ts` (the retry header on 401), `apps/app/test/budget.test.ts` (a stopped session now gets 403 before the budget check); `docs/DESIGN.md` ("อายุของ token": what "the process is open" means).
  - Tests: typecheck and lint pass; 838 tests pass.
  - Decisions made on the way (in DESIGN.md):
    - "The process is open" is "the token has not been cleared": the gateway checks only the hash and the status in the database. `session.ended` clears the token only of a session app holds as open, because the runner reports the end of an old process before it answers `session.start` of the new one; a test plays that order.
    - The automatic resume after a limit reset runs only on the plan, so its process gets no token; the test checks that nothing is stored then.
    - The subscription-mode 403 gets `x-should-retry: false` too, like every other refusal of a token.
- **Claude Code's session-naming call** (its own commit):
  - Found in CLI 2.1.337 (read from the bundled binary): the call is made for every new user message of a session that has no title yet, gated only by a server feature flag (`tengu_hazy_treehouse`, on by default). No env var or setting turns it off. The SDK's `query()` option `title` gives the session its title first ("skips automatic title generation"), and the CLI then skips the call.
  - Files: `apps/runner/src/query-options.ts` (`title: config.sessionId` for every session), tests `apps/runner/test/query-options.test.ts`, `apps/runner/test/contract.test.ts` (new block "Claude Code's session-naming call": none on the first and second message with a title, in `plan` and `gateway`; a control without the title makes it; the Planner tests now assert no naming call on the first draft and on every revision); `docs/DESIGN.md` (row 19, the "ทุก agent" row, the Planner's config and API key notes, the known limit).
  - Tests: typecheck and lint pass; 841 tests pass. The contract test measured with the real CLI: 2 calls for 2 turns in each mode and no naming call; the control's naming call carries the user's message; the Planner's cache prefix is unchanged.
  - Decisions made on the way (in DESIGN.md): the title is the harness session id, set by the runner like `settingSources: []`; nothing of the user's request is in it. The user's steps 2 to 4 (redirect to Haiku) were only for the case without a setting, so they were not done. Left as a known limit: other background calls that Claude Code makes on Haiku in `auth: plan` would run on the session's model through the gateway; the contract test sees none in ordinary turns.
- **The workspace scan and `.gitignore`** (asked by the user 2026-12-11; before, the scan skipped only `.git`, `node_modules` and `.harness`):
  - Files: `apps/runner/src/workspace.ts` (`scanWorkspace()` lists what `git ls-files --cached --others --exclude-standard` shows, minus tracked files deleted since; the walk only for a folder that is not a repository), `apps/runner/src/handlers.ts` (passes `exec` and `env`); test `apps/runner/test/workspace.test.ts` (6 new tests with real git: nested `.gitignore`, a negation, `.git/info/exclude`, `dist` and `.venv`, a tracked file that is ignored, a deleted one, names with spaces and newlines, symlinks, the hash ignores ignored files, never the repository above the workspace, never the repository's fsmonitor program); `docs/DESIGN.md` (`workspace.scan`).
  - Checked by hand: git 2.53 runs a repository's `core.fsmonitor` program on `ls-files` unless `-c core.fsmonitor=false` is given.
- **The PlannerService**:
  - Files, app: `src/planner/service.ts` (new), `src/planner/traffic.ts` (new: `planner-` ids to the PlannerService, the rest to the SessionManager, which never sees a Planner id at hello), `src/planner/input.ts` (`buildReplayMessage()`, `RETRY_MESSAGE_START` and `isRetryMessage()`, the `plan_answer` data tag), `src/harness.ts` and `src/context.ts` (wiring), `src/routes/sessions.ts` (New task without `skipPlanner` goes to the Planner; Stop task also stops a draft), `src/sessions/manager.ts` (`planner_not_ready` removed), `src/gateway/session-auth.ts` (`findCallerByToken()`: sessions first, then `tasks.planner_token_hash`), `src/gateway/routes.ts` (the caller may be a Planner: served only while the task is `planning`, the task and day caps without a card, usage with a null session), `src/services/budget.ts` (`checkTask()`), `src/services/tasks.ts` (each version's message, cost, duration and cache hit rate; `startedAt`), `src/sessions/session-files.ts` (the Bash check refuses `/sessions/planner-<uuid>`).
  - Tests: `apps/app/test/planner.test.ts` (new, 19 tests, both auth modes), `apps/app/test/session-files.test.ts` (3 cases), `apps/app/test/sessions.test.ts` (the `planner_not_ready` test now only checks `agent` without `skipPlanner`). Checked that the router, the token order and the gateway's task check each fail a test when broken.
  - Tests: typecheck and lint pass; 869 tests pass.
  - Decisions made on the way (moved into DESIGN.md "Planner" at the end of step 5, as the user asked):
    - Retry: when the last message has no answer, the same `planner_turns` row is sent again and its `created_at` moves to now. When it has one (a draft that ended `no_plan` after the harness's message), the last message the user sent is stored again and sent.
    - `planner.startedAt` and a version's duration start at the last message the user sent (also when Retry sent it again), not at the harness's message about a plan that did not pass: that message is part of the same draft.
    - A version's `message` is the request for v1 (not the whole first input) and the revise message after that. Its cost and cache hit rate cover all usage without a session after the previous version up to it, so a stopped or failed attempt in between counts toward the version that followed.
    - Outcomes of a draft: the process closed by app or by the idle timer → `stopped`; an interrupt nobody asked for → `stopped`; a crash or exit → `failed` `session_crashed`; `session.start` or `session.send` refused → `failed` `start_failed`; the gateway's subscription 403 → `failed` `auth_mode_changed` (Retry reopens on the plan); out of turns without a plan is an answer without a plan (sent back once, then `no_plan`).
    - On the plan, extra usage interrupts the draft like a session's turn, and it fails `limited` with the reset time.
    - The replay message is not stored in `planner_turns`: the turns stay the conversation as it happened. `planner_sdk_session_id` is cleared and set again from the new session's init.
    - Health names the Planner "Planner" in the unexpected-tools detail; the subscription 403 to a Planner token says "Retry the draft to continue on the plan."
    - The gateway takes the Planner's provider from its model (`ollama:` prefix), like the sessions' config does.

### Before step 5
- Asked by the user 2026-12-11, after step 4: check that the scan lists untracked files and falls back when git refuses the repository; confirm the Planner's idle timer never stops a draft; a visible state for "out of turns without a plan" with Retry and Revise (step 5's routes, steps 6 and 7's UI); at the end of step 5, move step 4's decisions into DESIGN.md.
- Files: `apps/runner/src/workspace.ts` (`GIT_WORK_TREE`, comments), `apps/runner/test/workspace.test.ts` (4 new tests: no commits, a repository of another user via git's `GIT_TEST_ASSUME_DIFFERENT_OWNER`, the walk when git refuses or is missing, another `core.worktree`), `apps/app/src/planner/service.ts` (an `idle_timeout` end never stops a draft), `apps/app/test/planner.test.ts` (the race), `docs/DESIGN.md` (`workspace.scan`; the idle timer in "Planner").
- Measured: in `harness-runner:latest` (git 2.39.5), a root-owned repository read as user 1000: exit 128 "detected dubious ownership" without `-c safe.directory`, the list with it. Locally (git 2.53), a `core.worktree` in the repository's config makes `ls-files` list another folder; `-c core.worktree` does not override it, `GIT_WORK_TREE` does. The tests of `GIT_WORK_TREE`, `safe.directory` and the idle-timer race each fail when that line is taken out. Tests: typecheck and lint pass; 874 tests pass.
- Found: the scan already listed untracked files (`--others`) and already fell back when git exited non-zero; the existing tests ran on repositories without commits. The `core.worktree` leak and the idle-timer race were real and are fixed.

### Step 5
- Files, shared: `src/api.ts` (`ApiError.error.details`, `RevisePlannerRequest`).
- Files, app: `src/routes/plans.ts` (new: revise, approve, cancel, `planner/retry`, `planner/revise`), `src/routes/api.ts` (registers it), `src/planner/service.ts` (`approve()`, `cancel()`, `redraft()`; the checks of revise and Confirm in one place, again inside Confirm's transaction; the `no_plan` message says when the Planner ran out of turns), `src/planner/input.ts` (`buildRedraftMessage()`), `src/sessions/manager.ts` (`startMain()`, used by Confirm and the skip path), `src/sessions/config-builder.ts` (`buildSnapshot()` takes the plan's model and effort as `overrides`), `src/http-error.ts` and `src/servers/common.ts` (`details`), `src/harness.ts` (the Planner gets the SessionManager).
- Files, docs: `docs/DESIGN.md` (the `tasks` columns, how a draft ends, Retry, Revise without a plan, the numbers of each version, extra usage, replay, Confirm's transaction, Cancel, the gateway's Planner provider and 403 text, health's name, the API table, the Plan card without a plan).
- Tests: `apps/app/test/planner.test.ts` (9 new tests through the routes: revise with the card's edits, answers and a long text; `planner_busy` and `plan_superseded` for revise and Confirm; Confirm with edits (approved plan, title, main on the plan's model, effort and budget, first message `plan` v1, the Planner closed); Confirm without edits and with edits equal to the plan; `plan_invalid` with its list and nothing written; a main session that cannot start and Resume sending the approved prompt; Cancel during a draft with a late result dropped; the Planner token refused after Confirm and after Cancel; out of turns without a plan, then Retry and Revise without a plan; Revise without a plan after a stopped first draft), `apps/app/test/planner-input.test.ts` (the redraft, retry and replay messages). The skip-Planner tests are unchanged and pass.
- Tests: typecheck and lint pass; 886 tests pass.
- Decisions made on the way (in DESIGN.md):
  - Revise without a plan is its own route, `POST /api/tasks/:id/planner/revise` with `{ feedback }`, for a first draft that stopped or failed; with a waiting plan it answers 409 `plan_proposed`, because the plan's revise carries the card's answers and edits.
  - Cancel closes the Planner (`session.close` also stops a running draft) instead of interrupting first, and sets a running draft to `stopped`.
  - After Confirm and Cancel the Planner token is cleared, so the gateway answers 401 (unknown); a 403 is for a known token of a task that no longer plans.
  - The skip path keeps its first message as the user's (`origin: user`) and runs the agent's own model and effort; only Confirm passes `overrides`.

### Before step 6
- Asked by the user 2026-12-11, after step 5: harden the scan now that git trusts each workspace's `.git/config`; a usage discriminator; check that the 401 to an old Planner token cannot turn health red; Ollama as the Planner model; DESIGN.md for all of it; one more step 6 item.
- Files, runner: `src/workspace.ts` (`gitFiles()`: a real `.git` folder only; `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`, `GIT_OPTIONAL_LOCKS`; `GIT_CEILING_DIRECTORIES` dropped, as `GIT_DIR` stops the search), `test/workspace.test.ts` (new: a `gitdir:` file and a symlink, no system or global config, the fsmonitor script with a control; changed: the refusal now uses a `.git` folder git does not take, since an explicit `GIT_DIR` skips the ownership check).
- Files, app: `src/db/schema.ts` and `drizzle/0003_usage_kind.sql` (+ meta), `src/services/usage.ts` (`kind` on every row), `src/services/limit-refresh.ts`, `src/gateway/routes.ts`, `src/sessions/manager.ts`, `src/planner/service.ts` (each writer sets its kind; health only while the task plans), `src/services/tasks.ts` (only `planner` rows); tests `test/db.test.ts` (migration 0003 and its backfill), `test/planner.test.ts` (a `local_job` row is not counted; the late 401 after Confirm and Cancel), `test/sessions.test.ts` (a 403 after Stop keeps health green), `test/api.test.ts` (a registered Ollama model refused as `planner.model`), `test/tasks.test.ts` (the step 2 test of the Planner's cost now writes `planner` rows and checks that a `local_job` row counts only for the task).
- Tests: typecheck and lint pass; 891 tests pass.
- Files, docs: `docs/DESIGN.md` (see the checklist above).
- Measured: an explicit `GIT_DIR` skips git's ownership check on git 2.39.5 (runner image) and 2.53, so `safe.directory` no longer matters and the flags carry the protection. With a `gitdir:` file, `ls-files --cached` lists another repository's skip-worktree entries, which `--deleted` does not remove. Ollama: not running here, so not measured; Settings refuses it as the Planner model.
- Found: the health bug was real. With the fake runner reporting the end at once, the first version of the test passed without the fix; it now sends the late events before the end, as the real runner does, and failed before the fix. The gitdir, global-config and health tests each fail without their line.
- Afterwards (asked by the user 2026-12-11, its own commit): DESIGN.md Backlog "Budget ระหว่างวางแผน" (the budget card's "add $X" for the task cap, then Retry; not built), with pointers from the Plan card's `budget` text and the known limit; CLAUDE.md "When you stop": end the report with the handoff prompt. PROGRESS.md: "Now" was there once; its done naming-call line was removed; the P4 local-jobs note now names `usage.kind`; step 6's checklist got the approved plan's items. No code changed, no tests run.

### Step 6
- Files, web: `src/pages/new-task.tsx` (effort chips, the switch, Agent only when skipping, the button's two labels, `plannerAgents()` and the list below the form), `src/pages/task-view.tsx` (the Planner panel, strip and composer; "หยุดงาน" also while drafting; "ปิดงาน" hidden while planning and for a cancelled task), `src/components/planner-panel.tsx` (new: the drafting line with its timer and Stop, the card without a plan, a first `PlanCard`, the ended states), `src/components/planner-strip.tsx` (new: the strip and ⋯), `src/components/composer.tsx` (one `MessageBox` for sessions and the Planner; `PlannerComposer`), `src/components/session-line.tsx` (`plannerText()`), `src/components/rail.tsx` (texts of a planning task), `src/lib/error-text.ts` (the Planner's API errors; `plannerErrorText()`), `src/lib/format.ts` (`formatClock()`, `formatDuration()`), `src/lib/queries.ts` (`cancel` and `planner/retry`, `usePlannerMessage()`, `useApprovePlan()`; `useTaskMutation` keeps the answer's type).
- Files, tests: `test/planner.test.tsx` (new, 13 tests), `test/pages.test.tsx` (New task: 6 tests, 4 before), `test/live.test.tsx` (the node's texts, 2 more states), `test/status.test.tsx` (rail texts and lamps of a planning task).
- Files, docs: `docs/DESIGN.md` ("หัวงาน", the popover's last draft, Cancel during a draft), this file.
- Tests: typecheck and lint pass; 909 tests pass (891 before). Each new web test was checked to fail with its code broken (sending while drafting, clearing the text before app has it, "ปิดงาน" while planning, no Stop while drafting, the wrong revise route, the switch and the effort not from Settings, the rail text, Ctrl+Enter confirming during a draft).
- Not looked at in a browser: no Chromium is installed here. Step 9 has the headless look.
- Decisions made on the way:
  - In DESIGN.md: during a draft the earlier plan's card keeps only ยกเลิก (DESIGN.md said the card cannot be used, and also that Cancel works during a draft); "หยุดงาน" shows while drafting; "ปิดงาน" is hidden for a cancelled task too; the popover's last draft is the version, when it arrived and how long it took, or the time so far while drafting.
  - The Planner card without a plan has the same three buttons for every error and for stopped, as DESIGN.md "Plan card" says. `no_plan` tells "out of turns" from "unreadable twice" by app's English message; the other errors show `message` under a Thai title. A daily budget also links to Settings, where it can be raised before Retry.
  - The list of agents is below the form, as in the mockup. DESIGN.md says "ข้างฟอร์ม" (beside the form); with the page's 760 px column the mockup puts it underneath. It lists ready agents that can be main (the Planner's catalog has the rest, but P2 plans are single), and says how many more have warnings.
  - The composer's label says "เพื่อขอแผน" without a plan and "เพื่อแก้แผน" with one; it takes text during a draft but does not send it. After a 409 `plan_proposed` or `plan_superseded` the task is read again and the text stays.
  - The text next to "ร่างแผน" names the Planner model and says the draft is paid from the task's budget; the average cost is P4.
  - Step 6 has a first Plan card with Confirm, so a task can go from New task to main before step 7. Step 7's checklist lists what it adds.
- Found, not changed (for the user): `POST /api/tasks/:id/done` closes a planning task. `finishTask()` checks only for active sessions, and a planning task has none, so it becomes `done` while its Planner process stays open until the idle timeout (the gateway refuses its token, as the task no longer plans). The UI no longer offers it. Fixed after step 6: 409 `task_planning` (see below).

### After step 6: the user's decisions
- Asked by the user 2026-12-11, before step 7. All five, plus two more after the first report: the budget reason codes and done on a cancelled task.
- Files, shared: `src/planner.ts` (`NoPlanReason`, `BudgetReason`, `PlannerErrorReason`; `PlannerError.reason`, null by default for rows stored before it), `src/api.ts` (`LastDraft`; `PlannerDto.lastDraft` instead of `error`; `RevisePlanRequest` without `edited`; `ApprovePlanRequest` is `{}`; `SavePlanEditsRequest`/`Response`); tests `test/api.test.ts`, `test/planner.test.ts`.
- Files, app: `src/sessions/manager.ts` (`finishTask`: 409 `task_planning`, 409 `task_cancelled`), `src/db/schema.ts` and `drizzle/0004_planner_finished_at.sql` (+ meta; backfills `ready` tasks from the turn that stored their plan), `src/planner/service.ts` (`planner_finished_at` set when a draft ends and cleared when one starts; one timestamp for a stored plan and its turn; `reason` in `#answered` and from `budgetReason()`; `saveEdits()` in the task's queue; approve and revise read `edited_json`), `src/services/tasks.ts` (`lastDraftOf()`; warnings of `edited ?? plan`), `src/routes/plans.ts` (`PUT /plans/:id/edits`); tests `test/planner.test.ts`, `test/tasks.test.ts`, `test/sessions.test.ts`, `test/db.test.ts`.
- Files, web: `src/lib/error-text.ts` (`task_planning`, `task_cancelled`; `plannerErrorText()` from `code` and `reason` only), `src/components/planner-panel.tsx` and `session-line.tsx` (`lastDraft.error`); tests `test/planner.test.tsx`, `test/events.ts`.
- Files, docs: `docs/DESIGN.md` ("Plan": `no_plan` reasons; "Planner": `planner_finished_at`, `lastDraft`, budget reasons, Confirm on the stored edits, done while planning or cancelled; "Plan card": texts by reason, the stored-edits flow; the New task row; the `tasks` and `plans` rows; the endpoint table; the P2 prompt's edits line), this file.
- Tests: typecheck and lint pass; 919 tests pass (909 after step 6). Each of 25 new behaviours was broken once by a script and its test failed, then the file was restored: done while planning and when cancelled; `lastDraft` outcome and null while drafting; `finishedAt` when stopped, failed, stored and cancelled, cleared for a new draft; the `no_plan` reason, its null default and the card title; the card reading `lastDraft`; the task cap winning, the budget reason before a draft and from the gateway, the budget card text; edits equal to the plan stored as null, no broadcast, the queue behind Confirm; Confirm and revise on the stored edits; the approve body; warnings of `edited ?? plan`; the 0004 backfill. Not covered by a test: the two new Thai error texts.
- Decisions made on the way (all in DESIGN.md):
  - No reason found to keep the edits in the browser. `PUT` takes the whole plan and stores null when it equals the Planner's; it answers the stored edits and the warnings; it does not broadcast, so another tab sees the edits on its next read; it waits in the task's queue, so an edit after Confirm gets 409 `plan_superseded`. A superseded version keeps the edits that went with its revise.
  - The approve and revise bodies refuse `edited` (strict objects), so an old client fails loudly instead of having its edits ignored.
  - `lastDraft` is null while a draft runs. `finishedAt` is null for stopped or failed drafts from before migration 0004.
  - Both caps reached: the reason is `task_cap`, since only a new task gets past it; the message still names both. A budget error without a reason (stored before) gets "ถึง budget"; a `no_plan` without one gets "Planner ร่างไม่ได้แผน". The card no longer has a title for both caps.
  - A stored plan's turn and `planner_finished_at` share one timestamp (the backfill reads the turn).
- Found: running vitest from `apps/app` instead of the root config fails every task read (`plannerStateOf is not a function`): the root config is the one that resolves `@harness/shared`. Not a bug in the code; run tests from the root.


### Step 7
- Files, web: `src/lib/plan-edits.ts` (new: `PlanEdits`, one per proposed plan: the card's draft and answers, saves 600 ms after the last change, one at a time, `flush()` before Confirm and revise, `leave()`; `usePlanEdits()`, `usePlanEditsState()`), `src/components/plan-card.tsx` (new: the card; the old first version left `planner-panel.tsx`), `src/components/planner-panel.tsx` (takes `edits`), `src/pages/task-view.tsx` (makes the edits, gives them to the card and the composer), `src/components/composer.tsx` (the revise waits for the save and takes the picked answers; `focusPlannerComposer()`; `MessageBox` `note`), `src/components/cards/question-card.tsx` (`Question` exported, with `lead` and a line under it), `src/components/cards/card.tsx` (`ErrorText` with the `details` list), `src/lib/api.ts` (`ApiRequestError.details`), `src/lib/queries.ts` (`useApprovePlan(edits)`, `usePlannerMessage(taskId, edits)`, `useAnswerPlanner()`), `src/lib/error-text.ts` (`plan_invalid`), `src/lib/format.ts` (`estimateTokens()`, `usdInputText()`).
- Files, tests: `test/plan-card.test.tsx` (new), `test/planning.ts` (new: the planning helpers that were in `planner.test.tsx`), `test/planner.test.tsx` (the title is an input now; the Thai texts of `task_planning` and `task_cancelled`; `details`; closing a task another tab cancelled), `test/utils.tsx` (`errorResponse` with details).
- Files, docs: `docs/DESIGN.md` ("วางแผน" item 5 said the edits stay in the browser: now app keeps them; "Plan card": the user's decision on `PUT` and how the card works; the `PUT` row), this file.
- Tests: typecheck and lint pass; 940 tests pass in 53 files (919 before); `vite build` of web works. Each of 40 new behaviours was broken once by a script and its test failed, then the file was restored: the 600 ms wait; the answer of a save, and a new read of the task, never going into the fields; one save at a time; Confirm and the composer's revise waiting for the save; a failed save stopping Confirm, said once; a 409 reading the task again; leaving the task sending what waits; the composer taking the picked answers, its note, the answers cleared after; a reload showing `edited`; "ใช้แผนของ Planner"; the title cut at 60 and an empty one going back; a budget that does not parse; `details` kept by `ApiRequestError` (only a list of strings) and shown by the card; the revision note (shown only for stopped or failed, its time, Retry, the Settings link); the assumed line only for an option; the answers button; the assumptions; the checks following the edits; nothing editable while drafting; no effort for Ollama; the `depends_on` hint; the total budget of the edits; the token estimate; the prompt folded; the brief editable; the Thai texts of `task_planning`, `task_cancelled` and `plan_invalid`. One break hung the first time (an endless save loop made by the break itself, not by the code); written as a clean break it was caught.
- Decisions made on the way (all in DESIGN.md "Plan card"):
  - The card keeps its own draft per proposed plan (`PlanEdits`, made in the task view and shared with the composer): what app answers and later reads of the task never go back into it. A new proposed plan gets a new draft; the composer's text is not touched.
  - Saves wait 600 ms and go one at a time with the whole plan, so app stores them in the order they were made. A failed save is shown under the edits ("บันทึกการแก้ไม่ได้") and is not retried by itself; a 409 reads the task again. Leaving the task sends changes that still wait.
  - The checks are worked out in the browser on every edit, with `validatePlan()` and `planValidation` (app's check of `edited ?? plan`). Confirm is not disabled by them: app's `plan_invalid` list is shown when it refuses.
  - The answers picked in the card also go with a revise from the composer (it says so); they are cleared once app has them. Without that they were lost when the new version came.
  - "แก้ในการ์ด N จุด" with the save state, and "ใช้แผนของ Planner" to go back (app stores null).
  - An empty title goes back to the Planner's when the field is left. A model not in `models.yaml` stays in the list, marked. "ประมาณ N tokens" is characters ÷ 4.
  - The revision note: "ร่าง vN+1 ไม่สำเร็จ: …" or "หยุดร่าง vN+1 แล้ว", the time it ended, the reset time for `limited`, Settings for `daily_cap`, the English message as detail, Retry, and that plan vN can still be confirmed or revised.
- Found, fixed in DESIGN.md: "วางแผน" item 5 still said the card's edits stay in the browser until Confirm or revise, which the decisions on step 6 had changed.
- Not looked at in a browser: no Chromium here.

### Before step 8: the Docker folders
- Asked by the user 2026-12-11: after `docker compose up -d`, every workspace said its folder was missing, creating one failed with `EACCES: permission denied, mkdir '/workspaces/testing'`, and new tasks failed.
- Measured: the host folders are `1000:1000` like the user (`id -u` 1000) and the containers (`user: 1000:1000`); the bind sources were right (`/home/kaano/harness/workspaces` and the others). Inside the runner `/workspaces` and `/sessions` were empty, `0:0` mode 755, on tmpfs from `/docker-desktop-bind-mounts/Ubuntu/<hash>` (`/proc/self/mountinfo`), while app's three were the real ext4 folders. Both containers were started by Docker at 05:42 UTC (`restart: unless-stopped`, after Windows or Docker Desktop started); app's first start logged `SqliteError: unable to open database file` and Docker restarted it 13 s later with the real folders. The runner did not crash and kept the placeholders. `docker compose up -d` changes nothing while the containers are up to date. Nothing on the host needed a change.
- Files: `packages/shared/src/folders.ts` (new: `mountAt()`, `folderProblem()`, `unwritableFolders()`, exported as `@harness/shared/folders` so the browser never loads it), `packages/shared/package.json` (the `./folders` export), `vitest.config.ts` (an alias for the subpath), `apps/runner/src/index.ts` and `apps/app/src/index.ts` (the check at start, exit 1), `apps/runner/Dockerfile` (`HEALTHCHECK`); test `packages/shared/test/folders.test.ts` (7 tests, with the mountinfo lines read from the two containers); `docs/DESIGN.md` ("Windows"), this file.
- Tests: typecheck and lint pass; 947 tests pass in 54 files. Each of 7 parts of the check was broken once and its test failed. Built both images under a separate tag and ran them with `--network none` and dummy secrets: root-owned `/workspaces` and `/sessions` (runner) and `/data` (app) exit 1 with the reason; writable folders start ("Harness runner started", "Harness app is listening"); the health check command passes on writable folders and fails on a root-owned one. The check images and containers were removed; the user's running stack was not touched. Docker Desktop's real placeholder cannot be made on purpose, so its text is tested with the measured mountinfo only.
- Decisions made on the way (in DESIGN.md "Windows"):
  - The check creates a missing folder first, as app does in development, so only a folder that exists and cannot be written stops the start. A mount point always exists, also as a placeholder.
  - One function for both apps in `@harness/shared/folders` (a subpath, not the main entry, which the web bundle loads).
  - No change to the bind paths, the container user or the restart policy: they were right. The restart policy is what makes the exit heal the start.

### Before step 8, part A: what a session is doing
- Asked by the user 2026-12-12: only "main กำลังทำงาน" and rows of raw commands showed, so it was not clear what a session does. UI only, nothing added to system prompts.
- Measured first:
  - The real database (read-only, shapes only): 53 thinking blocks in three Claude sessions, 18 with text: short notes of the model on what it found and does next. All 28 Bash calls had a `description`. No session had a todo tool.
  - The real CLI with the fake API, in `plan` and `gateway`: `thinking: { type: 'adaptive', display: 'summarized' }` changes only `thinking.display` and drops one beta header; tools, system, messages and `output_config` are equal. The text arrives in the `assistant` message and as `thinking_delta`.
  - The API docs: the same is billed for every `display`, and changing it between turns is supported. The todo tools are on by default only up to Opus 4.7, Sonnet 4.6 and Haiku 4.5.
- Files, shared: `src/session-config.ts` (`SessionConfig.thinking`, not in the snapshot).
- Files, app: `src/sessions/config-builder.ts` (`thinking` for Claude sessions, not for the Planner or Ollama); test `test/config-builder.test.ts`.
- Files, runner: `src/query-options.ts` (passes it on); tests `test/query-options.test.ts`, `test/fake-anthropic.ts` (`THINK <text>`), `test/contract.test.ts` (new block "what a session is doing", 4 tests, which reads the events with app's `storedMessage()` and the web's `applyEvents()` and `todoList()`).
- Files, web: `src/lib/todos.ts` (new: `todoList()`), `src/lib/activity.ts` (new: `currentActivity()`), `src/lib/tools.ts` (`toolDescription()`, Monitor), `src/lib/transcript.ts` (`thinking` items and deltas, `turnFrom`), `src/stores/transcripts.ts` (readers share one feed; `useActivity()`), `src/components/thinking-row.tsx` (new), `src/components/tool-row.tsx`, `src/components/transcript.tsx`, `src/components/session-line.tsx` (`SessionNode`), `src/components/session-strip.tsx` (the checklist), `src/pages/task-view.tsx` (the key, below); tests `test/live.test.tsx`, `test/transcript.test.ts`, `test/events.ts`.
- Files, docs: `docs/DESIGN.md` ("Session กำลังทำอะไร", the Task view bullets, the "ทุก agent" row, the config list, SDK rows 23 and 24), this file.
- Tests: typecheck and lint pass; 969 tests pass in 54 files (947 before); `vite build` of web works. Each of 55 new behaviours was broken once by a script, from a green start, and a test failed, then the file was restored. A replay of the newest real coder session (1,086 events) through the new functions gives the activity texts as expected, in 16 ms.
- Decisions made on the way (all in DESIGN.md):
  - "Latest" is the newest call of the running turn: its description, else its row. An older call that has a description is not looked for, because it would name finished work.
  - The entry in progress in a todo list wins also when it is left from an earlier turn.
  - The todo tools stay off: adding them to `CLAUDE_CODE_TOOLS` would change the cached tool list, which the user ruled out for this step.
  - The Planner gets no thinking summaries: its messages are neither stored nor shown.
  - In an MCP tool a `description` is content, so its row stays as it was.
- Found, fixed here: the status strip and the composer had the same React key, so changing between two sessions left the old strip on screen. It needs two sessions in a task, so nobody could meet it before P3.
- Found, not changed: `system/thinking_tokens` progress messages are stored in `events` (878 of 1,157 rows in the real database) although nothing reads them.

### After part A: the user's answers
- Asked by the user 2026-12-12: the todo tools for the agents that use the standard Claude Code tools, and no more stored `system/thinking_tokens`. The line for fixes from the user's browser check was left as a template, so there was nothing to fix.
- Files: `apps/app/assets/agents/coder/AGENT.md` (the tools written out as a list, with the three todo tools), `apps/app/src/sessions/manager.ts` (`event()` drops `thinking_tokens` before it is stored or broadcast); tests `apps/app/test/config-builder.test.ts`, `apps/app/test/sessions.test.ts`, `apps/runner/test/contract.test.ts`; `docs/DESIGN.md` (the agent table, "Todo list", SDK row 24, the `events` row), this file. Not committed: `agents/coder/AGENT.md`, the same edit.
- Tests: typecheck and lint pass; 970 tests pass in 54 files. Each of 4 breaks made a test fail. With the real CLI `coder` gets exactly the tools on its list, in `plan` and in `gateway`.
- Decisions made on the way (in DESIGN.md row 24): `coder` writes the list out, as DESIGN.md already said, instead of `CLAUDE_CODE_TOOLS` getting the todo tools, so `tools: claude_code` stays equal to the SDK's preset. An SDK upgrade that changes `CLAUDE_CODE_TOOLS` fails a test until `coder`'s list follows.

### Before step 8, part B: auto-accept
- Asked by the user 2026-12-12: a toggle "อนุมัติอัตโนมัติ" per Claude session, so that it goes on without approval cards.
- Measured first, with the real CLI and the fake API, in `plan` and `gateway` (DESIGN.md "ความต่างของ SDK" rows 25 to 29):
  - `auto` works in both, can be changed before the first message and during a turn, and blocks a call when no verdict comes. The check is part of the session's own request (`safeguards`), and the cached prefix does not change.
  - The third blocked call in a row reaches `canUseTool`. Questions and leaving plan mode still ask; deny rules hold; a card that waits keeps waiting.
  - A change during plan mode ends plan mode without asking about the plan. A start with `auto` on a model without it silently gives `default`.
  - In `auto`, Read, Glob and Grep open any file without asking: also the transcripts of other sessions, which app refused before because those calls asked.
- Files, shared: `src/enums.ts` (`SessionPermissionMode`), `src/session-config.ts` (the config may say `auto`, the snapshot may not), `src/rpc/methods.ts`, `src/rpc/jsonrpc.ts` (`MODE_REFUSED`), `src/api.ts` (the toggles, `harness.auto_accept`, `SessionDto.autoAccept` and `permissionMode`), `src/session-files.ts` (moved from app, now also for the runner; a subpath export in `package.json` and an alias in the root `vitest.config.ts`); tests `test/session-files.test.ts` (moved), `test/schemas.test.ts`, `test/api.test.ts`.
- Files, runner: `src/session-guard.ts` (new: the hook), `src/query-options.ts` (the hook for every session; `auto` refused for `ollama:*`), `src/sessions.ts`, `src/handlers.ts`; tests `test/session-guard.test.ts` (new), `test/sessions.test.ts`, `test/query-options.test.ts`, `test/connection.test.ts`, `test/fake-query.ts`, `test/fake-anthropic.ts` (verdicts), `test/contract.test.ts` (new block "auto-accept: the auto mode"; four older tests follow the hook, which now refuses before Claude Code or app does).
- Files, app: `drizzle/0005_auto_accept.sql` with its snapshot and journal, `src/db/schema.ts`, `src/sessions/manager.ts`, `src/sessions/config-builder.ts` (`sessionMode()`), `src/sessions/calls.ts`, `src/sessions/messages.ts`, `src/planner/service.ts`, `src/services/tasks.ts`, `src/routes/sessions.ts`; tests `test/sessions.test.ts`, `test/planner.test.ts`, `test/config-builder.test.ts`, `test/db.test.ts`, `test/helpers.ts`.
- Files, web: `src/components/session-strip.tsx`, `src/components/session-line.tsx`, `src/components/plan-card.tsx`, `src/components/transcript.tsx`, `src/lib/plan-edits.ts`, `src/lib/transcript.ts`, `src/lib/queries.ts`, `src/lib/error-text.ts`; tests `test/live.test.tsx`, `test/plan-card.test.tsx`, `test/transcript.test.ts`, `test/events.ts`, `test/planning.ts`.
- Files, docs: `docs/DESIGN.md`, this file.
- Tests: typecheck and lint pass; 1,015 tests pass in 55 files (970 in 54 before); the build of all packages works. Each of 53 breaks, one or more for each new behaviour, made a test fail, then the file was restored.
- Decisions made on the way (all in DESIGN.md):
  - `auto`, not `bypassPermissions`, which checks nothing and would need `allowDangerouslySkipPermissions` on every Claude session from its start.
  - The hook on other sessions' folders came forward from P5: without it auto-accept would have opened every transcript. It runs for every session and decides nothing else. The rest of P5's hook stays in P5.
  - The snapshot keeps the mode of AGENT.md; the mode sent is worked out on each start from `sessions.auto_accept`. The database changes only after Claude Code took the mode, so the switch never shows what does not run.
  - In plan mode the change waits until the agent leaves it. When Claude Code reports another mode than the stored one, app sets it again; when the model has no `auto`, app turns the switch off and the transcript says why.
  - The toggles are not part of the plan: stored beside it, off in a new version, not sent to the Planner, not counted in "แก้ในการ์ด N จุด". A row moved to Ollama loses its toggle.
  - `acceptEdits` and `dontAsk` agents get `auto` too. For `dontAsk` this widens what they can do: calls refused before are now checked by the classifier instead.
- Not looked at in a browser: no Chromium here. Not tried with a real token.

### Before step 8, part C: file tools stay in the workspace
- Asked by the user 2026-12-13: close part of what part B left open until P5. Either the SDK's `permissions.blockReadsOutsideWorkingDirectories` or the runner's hook, and tell the auto mode check about the shared container.
- Measured first, with the real CLI and the fake API, in `auto` (DESIGN.md "ความต่างของ SDK" rows 30 and 31):
  - `blockReadsOutsideWorkingDirectories` also binds Bash: `ls -d /tmp` and `cat /etc/hostname` raise a card. `blockWritesOutsideWorkingDirectories` takes `EnterWorktree` and `ExitWorktree` off the tool list. The hook does neither, so the hook it is.
  - `autoMode.environment` arrives with `settingSources: []`, in the request's `safeguards` only, and in the prompt of the classifier that Claude Code asks itself when no verdict comes. "Host containment" is one of Claude Code's own entry names, not filled in by default. No settings file is written to the session's folder.
  - Claude Code expands no `$HOME` and no `file://` in a path, and no `Glob` pattern or `Grep` glob leaves the folder it starts in.
- Files, shared: `src/session-files.ts` (`within` exported; a search without a path names the current folder).
- Files, runner: `src/session-guard.ts` (`sessionGuard()`, was `otherSessionsGuard()`; `outsideRefusal()`), `src/query-options.ts` (the workspace for the hook, `hostContainment()`, `settings`); tests `test/session-guard.test.ts`, `test/query-options.test.ts`, `test/contract.test.ts` (two new tests; the tests about cards and rules outside the workspace run on an Ollama session now, because on Claude the hook answers first).
- Files, docs: `docs/DESIGN.md`, this file.
- Tests: typecheck and lint pass; 1,022 tests pass in 55 files (1,015 before). Each of 17 breaks made a test fail, then the file was restored.
- Decisions made on the way (all in DESIGN.md "โฟลเดอร์ของ session" and "อนุมัติอัตโนมัติ"):
  - The rule holds in every mode, not only in `auto`: a Claude session with the switch off gets no card for a file outside its workspace any more, it is refused.
  - Sessions on Ollama keep their cards, as the user named Claude sessions. P5 decides about them (its prompt says so).
  - The Host containment entry names the session's own `/sessions/<session id>` as its own; everything else there is a neighbour.

### Before step 8, part D: the cooldown of the auto-accept switch
- Asked by the user 2026-12-13: their mouse sometimes registers one click as two, which turned the switch on and straight off.
- Files, web: `src/components/auto-accept-switch.tsx` (new: `AutoAcceptSwitch`, `AUTO_ACCEPT_COOLDOWN_MS`), `src/components/session-strip.tsx`, `src/components/plan-card.tsx`, `src/lib/plan-edits.ts` (`savingAutoAccept`: the toggles that the save on its way changes); tests `test/live.test.tsx`, `test/plan-card.test.tsx`, `test/utils.tsx` (`stopTheClock()`).
- Files, docs: `docs/DESIGN.md` ("อนุมัติอัตโนมัติ"), this file.
- Tests: typecheck and lint pass; 1,027 tests pass in 55 files (1,022 before). Each of 13 breaks made a test fail, then the file was restored.
- Found: the switch in the details was `disabled` while its request waited, which dimmed it for a moment on every click. It ignores clicks now without changing its look.
- Decisions made on the way (in DESIGN.md): each switch has its own cooldown; in the Plan card a save of other fields does not hold the switches; a change that fails lets the switch go again once the 500 ms are over.
- Report, nothing changed. The clicks were measured with a throwaway test (two on each control; app answering at once, or not at all); what app does with a repeated request, and the select, are from reading the code. หยุดร่าง was not measured: it is disabled while its request waits, like the others.
  - Confirm, Approve, Deny, Send and both Stop buttons are disabled a moment after the first click (TanStack Query tells React on a zero timer), so a second click 20 ms later does nothing. Only two clicks in the same instant send twice, which a mouse hardly does. App then refuses the second one, or ignores it (หยุดงาน), except Send: the message would be sent twice.
  - The second click can act when app has answered in between and something else has taken the place of the button: the next approval card's Approve or Deny (with two cards waiting: the second call answered unread), ปิดงาน in the place of หยุดงาน, ทำต่อ in the place of หยุด session นี้.
  - auto/manual in the Plan card is a select: a second click closes its list. It sends the chosen value, never "the other one".

### Before step 8, part E: double clicks on a button that takes another's place
- Asked by the user 2026-12-13, from part D's report: the second click of a double click landed on the next approval card, on ปิดงาน after หยุดงาน and on ทำต่อ after หยุด session นี้.
- Files, web: `src/lib/cooldown.ts` (new: `CLICK_COOLDOWN_MS`, was `AUTO_ACCEPT_COOLDOWN_MS`; `useCooldown()`, `useFreshCooldown()`, `useCooldowns()`), `src/components/fresh-button.tsx` (new), `src/components/auto-accept-switch.tsx`, `src/components/cards/approval-card.tsx`, `card-tray.tsx`, `card.tsx` and `session-cards.tsx`, `src/components/session-strip.tsx`, `src/pages/task-view.tsx`; tests `test/cards.test.tsx`, `test/live.test.tsx`, `test/plan-card.test.tsx`, `test/planner.test.tsx`, `test/utils.tsx` (`untilItTakesClicks()`).
- Files, docs: `docs/DESIGN.md` ("คลิกที่นับเป็นสอง", "การ์ด approval"), this file.
- Tests: typecheck and lint pass; 1,038 tests pass in 55 files (1,027 before). Each of 17 breaks made a test fail, then the file was restored. One survived first (ทำต่อ dimmed while the stop still waited) and got a test.
- Decisions made on the way (in DESIGN.md):
  - The 500 ms of the approval cards start at the click, not at app's answer, and also hold a card that comes after the last one is gone. Ctrl+Enter is held too. Cards of other sessions are not.
  - No approval card puts the focus on a button any more, also not the first one with `defaultToNo`, which started on Deny: the card's frame takes it. The SDK's text says to open such a prompt on its decline option; its purpose, that no single key approves, still holds.
  - ทำต่อ is also the button on the card of a stopped session, so that one waits 500 ms too, with its Ctrl+Enter. ปิดงาน and ทำต่อ dim only for their own request, not for the stop that still waits.

### Before step 8, part F: the runner's hook
- Asked by the user 2026-12-13: one rule for file paths in every session, refusals that look like refusals, and a report on Bash.
- Why sessions on Ollama kept their cards: only because the user's words in part C named Claude sessions. Nothing depended on it, so it was changed.
- Measured with the real CLI and the fake API:
  - The hook did answer with a deny decision. "PreToolUse:Bash hook error: …" is how Claude Code words any deny of a hook; the message's `tool_result_meta` says `refused_by: hook` and `decision: reject` (DESIGN.md "ความต่างของ SDK" row 32).
  - 19 ways to write a Bash command that opens another session's file: the hook refuses only `/sessions/<uuid>` written in full. Globs, variables, `cd /sessions`, `//`, `/./`, quotes inside the path, `$CLAUDE_CONFIG_DIR/..`, `grep -r` and `find` from above, and a program get past it. With auto-accept off, Claude Code's `blockedPath` lets app refuse most of them, and the rest raise an ordinary card; with it on, only the classifier is left. The table is in DESIGN.md "Security"; nothing was closed, as asked.
- Files, shared: `src/refusals.ts` (new: the refusal texts, `harnessRefusal()`), `src/session-files.ts`, `src/index.ts`.
- Files, runner: `src/session-guard.ts` (the workspace is required now), `src/query-options.ts`; tests `test/session-guard.test.ts` (also what gets past the hook), `test/query-options.test.ts`, `test/contract.test.ts` (`withoutHook()`: three tests of Claude Code's own behaviour used an Ollama session to get past the hook; a new test that a refusal is a decision and shows as refused).
- Files, app: `src/sessions/calls.ts` (an import). Files, web: `src/lib/tools.ts` (`refusalOf()`, `outcomeText()`), `src/components/tool-row.tsx`; tests `test/transcript.test.ts`, `test/live.test.tsx`.
- Files, docs: `docs/DESIGN.md` ("โฟลเดอร์ของ session", "การ์ด approval", SDK row 32, the Security table, the P5 prompt with the injection test), this file.
- Tests: typecheck and lint pass; 1,050 tests pass in 55 files (1,038 before). Each of 15 breaks made a test fail, then the file was restored.
- Decisions made on the way (in DESIGN.md): the reasons show in short Thai on the row, and the opened row has the English text the agent got. The agent itself still reads Claude Code's "hook error" words, which nobody can change from the hook. Blocks by the classifier and by deny rules are not the harness's own and look as before.

### Before step 8, part G: long tool output saved to a file
- Asked by the user 2026-12-13: the agent quoted the path of a saved output, which means nothing to the user. A chip that opens the file instead. Done in two sessions; the auto mode classifier blocked the web and test edits in the first one, and nothing in the second.
- Measured with the real CLI (DESIGN.md "ความต่างของ SDK" row 33): Bash output goes to `b` and 8 characters `.txt`, the output of another tool to `toolu_….txt`. The output of a command that fails is not saved: it is cut in the middle, so there is no chip. The names of MCP tools are from the CLI's code only.
- Files, shared: `src/saved-output.ts` (new: `SAVED_OUTPUT_PATH`, one rule for the runner and the web), `src/index.ts`, `src/rpc/methods.ts` (`session.readToolResult`, `ToolResultFile`).
- Files, runner: `src/tool-results.ts` (new), `src/read-start.ts` (new, from `workspace.ts`, which uses it for `CLAUDE.md`), `src/workspace.ts`, `src/handlers.ts`; tests `test/tool-results.test.ts` (new), `test/contract.test.ts` (one new test), `test/connection.test.ts`.
- Files, app: `src/routes/sessions.ts` (the route), `src/sessions/manager.ts` (`toolResult()`), `src/sessions/config-builder.ts` (the line in `HARNESS_PROMPT`); tests `test/tool-result.test.ts` (new), `test/helpers.ts`.
- Files, web: `src/lib/saved-output.ts` (new), `src/components/saved-output.tsx` (new: the chip, `SavedText`), `src/components/tool-row.tsx`, `transcript.tsx`, `markdown.tsx`, `code-block.tsx`, `thinking-row.tsx`, `src/lib/activity.ts`, `src/stores/transcripts.ts`; tests `test/saved-output.test.tsx` (new), `test/transcript.test.ts`.
- Files, docs: `docs/DESIGN.md` ("ผลลัพธ์ที่ยาวเกิน", the two API tables, SDK row 33, the line and its note under "Harness (ทุก session)"), this file.
- Tests: typecheck and lint pass; 1,076 tests pass in 58 files (1,050 in 55 before). Each of 51 breaks made a test fail, then the file was restored. One survived first (a code block with a chip must not get colours) and its test was made stricter.
- Decisions made on the way (in DESIGN.md):
  - The runner takes a session id only as a UUID, and refuses a session whose own folder is a link. A link between two saved files of the same session still opens, because it leads to the session's own file.
  - The note about a cut file stands only at its end, as asked; the first version also had one at the top.
  - The chip stands next to the row, not in it: a link cannot be inside a button. The line itself, the running line and the session line say "ผลลัพธ์เต็ม" without a link.
  - A code block with such a path has no colours: they would cut the path into pieces.
  - Approval cards and the input of an opened row keep the real path, so that the user sees exactly what runs.
- Not looked at in a browser.

### Step 8
- Web only: app already sent everything the list needs (step 4). No change to the API, the database or a prompt.
- Files: `apps/web/src/lib/plan-history.ts` (new: what a version says, the changes between two plans, the line diff with hunks, `usePlanHistory()`), `src/components/plan-version.tsx` (new: the old version's card), `src/components/planner-strip.tsx` (the list in ⋯), `planner-panel.tsx`, `plan-card.tsx` (`TextSection` can be read-only, shared words), `change-view.tsx` (`wrap`), `cards/card.tsx` (`takeFocus`), `src/pages/task-view.tsx`; tests `test/plan-history.test.tsx` (new), `test/change-view.test.tsx`; `docs/DESIGN.md` ("ประวัติแผน", "คลิกที่นับเป็นสอง"), this file.
- Tests: typecheck and lint pass; 1,098 tests pass in 59 files (1,076 in 58 before). Each of 48 breaks made a test fail, then the file was restored. One survived first (`readOnly` on the old prompt; its value could not change anyway) and got an assertion.
- Found on the way: a click in the list closes the popover over the Plan card, so the second half of a double click could have confirmed or cancelled the plan. The whole panel rests for the same 500 ms after a switch.
- Decisions made on the way (all in DESIGN.md under "ประวัติแผน"):
  - The list shows the first sentence of the summary, never the message sent, whose frame is the harness's English.
  - The old version opens in the panel, in place of the Plan card, not in the popover.
  - Both versions are compared as their cards showed them (`edited ?? plan`).
  - Anything new from the Planner brings the current plan back.
- Not looked at in a browser: this machine has no Chromium now. Only the built CSS was checked for the new classes of the wrapped diff.

### Step 9
- Files: `package.json`, `pnpm-lock.yaml` (Playwright 1.66.0, root dev dependency); `apps/web/src/components/plan-card.tsx`, `tool-row.tsx`, `thinking-row.tsx` (the two fixes); `apps/app/assets/agents/coder/AGENT.md` (a comment); `docs/DESIGN.md`, this file.
- Tests: typecheck and lint pass; 1,098 tests pass in 59 files; `docker compose build` works. On those images, with the fake API: the Definition of done 100 of 100, the browser 54 of 54.
- Outside the repo, in `/home/kaano/harness-p2-step9/`: `stack.sh` and `override.yaml` (a throwaway stack `harness-p2check` on port 3900 with its own folders and secrets), `fake-api.mjs` (the Anthropic API and Ollama, as a container that answers to `api.anthropic.com`), `dod.mjs`, `ui.mjs`, `accept-edits.mjs`, and 113 screenshots in `screenshots/`. The stack was taken down; the user's own stack was not touched.
- The Definition of done covers: the whole way from New task to done in both auth modes with a restart of both containers in the middle, stopped, retried, failed and cancelled drafts, a plan that is wrong once and twice, skip Planner, health.
- The browser covers: login, the first-run wizard, every page, dark and light, 390 px wide; the Plan card with edits that survive a reload, v2 from a message and v3 from an answer; the plan history and its wrapped diff; refused calls; the chip. A double click on each of the buttons from parts D and E was made with the second press on the button that had come under the pointer (it was read from the page). No CSP violation, console error or request to another host; an inline script was put in to see that the CSP blocks and reports it.
- Bugs found and fixed, both only in a narrow window:
  - Plan card: the Model and Effort selects shrank to their arrow (50 px for a text of 116), because `w-full` lets a table cell shrink them. They are as wide as their longest option now, and the table scrolls.
  - Transcript: a refused call, and a row with a chip, pushed their arrow 22 to 70 px out of the row. Under 640 px the name column is narrower in every row, the status gives way, and the chip goes below its row. Wider windows are unchanged.
  - jsdom has no layout, so there is no unit test for these. `ui.mjs` measures them at 320, 390, 639, 640, 900 and 1280 px. The images from before each fix failed the same measurement.
- Measured on the way, DESIGN.md corrected: in `acceptEdits` Bash that is not read-only does not always ask (SDK row 34).
- Thai in a monospace font shows as boxes in the screenshots: this machine has no Thai system font and the bundled mono font has no Thai. A computer with a Thai font falls back to it.
