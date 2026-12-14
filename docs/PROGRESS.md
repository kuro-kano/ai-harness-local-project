# Progress: Phase 3 (Orchestration)

Branch: `phase-3` (from `main` at 0917841). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/pasted-content-id-2b0a-start-steady-breeze-of-74eea040-9fbe-4396-bcc9-21422e0b3c20.md` (approved 2026-12-14).

## Phase 2

- Done: steps 0 to 9 and parts A to G before step 8. The user reported on 2026-12-14 that the browser check of step 8 and the run with the real token passed.
- The full Phase 2 log is in git: `git show 0917841:docs/PROGRESS.md`.

## Decisions of 2026-12-14

Approved by the user with the plan. They are not in DESIGN.md yet: step 1 writes them there.

The user's answers:

- **Task lamp**: follows main, because a failed worker sends main a `blocked` report. Amber when nothing else in the task is running and a worker was stopped or hit the plan limit; the line below names that worker.
- **Reviewer's `npm test`**: `dontAsk` without a rule for it. It is refused at once, the reviewer reads and says that no tests ran, and coder runs them. With auto-accept on in the Plan card the classifier decides.
- **Undo**: snapshots in a git folder of the harness under `sessions/`, before every turn that can write, with a restore screen. Not a ref in the workspace's own `.git`.
- **`coder` keeps `acceptEdits`**: `rm -rf`, `mv` and the like inside the workspace run without a card (DESIGN.md "ความต่างของ SDK" row 34). For the Security table.

Gaps in DESIGN.md that the plan fills:

1. `spawn_worker(key, brief?, agent?)`: for a key outside the plan main names an agent. Without one, the tool answers with the agents that can be workers. Model, effort and budget come from that agent; the user approves or refuses.
2. "รอฉันกด" (`run: manual`) uses the same card: it comes when main wants that worker, and the worker starts after the OK. No extra endpoint.
3. A `blocked` report does not start the workers that depend on it (DESIGN.md now says that any report does). Main is told, and can retry the first worker or start the next one anyway by calling `spawn_worker` again. If main does neither and nothing else runs, the task lamp is amber too.
4. Write lock: one session at a time per workspace, for each turn, across tasks, main included. The user's own message to a session that can write waits too: "รอคิว" and what it waits for.
5. Slots: `sessions.max_concurrent` counts every session in a turn. Only workers wait for a slot, main never does. A running Planner does not count.
6. While main is stopped or in error, reports wait in the mailbox and arrive with the next message or Resume. Stop stays stop.
7. Raising the task's budget on one card continues every session that this cap stopped.
8. Every new main gets the harness tools, also with a single plan or without the Planner. Sessions from before P3 get none.
9. The end of a turn is the SDK's `session_state_changed: idle`, not `result`, so the lock is not given away while Claude Code still has a message in line. Step 3 measures it first.

Told to the user, nothing to build: every seeded worker agent has `Write` or `Bash`, so in one workspace workers run one at a time. Without `Write`, researchers could run side by side (an edit on the Agents page).

## Steps

- [ ] Step 0. Check scripts into the repo
  - [ ] `checks/` with `stack.sh`, `override.yaml`, `lib.mjs`, `fake-api.mjs`, `dod.mjs`, `ui.mjs`, `accept-edits.mjs` and `sheets.mjs` from `/home/kaano/harness-p2-step9/`, and a short README
  - [ ] Paths from the script's own place (`stack.sh`, `ui.mjs` and `sheets.mjs` name `/home/kaano/harness`), and no phase in the names
  - [ ] Output in `checks/out/`, ignored by git and ESLint; `checks/` in `.dockerignore`; console and browser globals allowed there in `eslint.config.js`
  - [ ] Proof on freshly built images: the same results as in Phase 2 (`dod.mjs` 100 of 100, `ui.mjs` 54 of 54)
  - [ ] The old folder stays: the user deletes it
- [ ] Step 1. Decisions into DESIGN.md, and the reviewer
  - [ ] DESIGN.md, in Thai: everything under "Decisions of 2026-12-14", the Security row for `acceptEdits`, the lamp table, the closed "Open item" lines of the P3 prompt
  - [ ] `apps/app/assets/agents/reviewer/AGENT.md`: `dontAsk`, and a description and text that no longer promise tests (the Planner reads the description). The same edit in the user's `agents/reviewer/AGENT.md`, not committed (the user agreed)
  - [ ] Contract test "the seeded reviewer": `git diff` and read-only commands run, `npm test` is refused without a card
  - [ ] The user's OK on the DESIGN.md diff
- [ ] Step 2. Undo (early, because it protects the workspaces while the rest is tested)
  - [ ] Runner, `apps/runner/src/snapshots.ts`: a git folder per workspace in `/sessions/snapshots/`, the files of `gitFiles()` and `walkFiles()` in `workspace.ts`, byte for byte, nothing new when nothing changed; the newest 50 per workspace; files over 50 MB are skipped and named
  - [ ] Measured with the runner image's git (2.39.5): time and size
  - [ ] RPC to snapshot, list, compare and restore; a snapshot before each writing turn in `SessionManager.startMain()` and `#deliver()`. If it fails, the turn goes on and the transcript says so
  - [ ] One shared helper for "can write" (`Write`, `Edit`, `NotebookEdit` or `Bash` in the tools), for the lock of step 5 too
  - [ ] Restore screen from the ⋯ details: the changes since, files to tick (deleted ones are ticked); it saves the current state first, and is refused while a session that can write is at work there
  - [ ] `session-files.ts`: the Bash check knows the snapshots folder
  - [ ] In DESIGN.md what it does not cover: ignored files (`.env`), nested repositories, files made and deleted within one turn
- [ ] Step 3. Harness tools in the runner
  - [ ] Shared: `harness-tools.ts` (names, inputs, descriptions per role), `SessionConfig.harness` (optional: older snapshots have none), a call id in `HarnessCallParams`
  - [ ] Runner: one `createSdkMcpServer` per session (`alwaysLoad: true`), and `AppChannel.harnessCall()`, which sends the same call again after a reconnect, like `requestPermission()`
  - [ ] Contract tests with the real CLI: tools in the first request; no card in `default`, `acceptEdits`, `dontAsk` and `auto`; still there after a resume; main and worker see only their own
  - [ ] Measured with the real CLI: a message sent during a tool call reaches the model; the turn-over event comes only when no message is left in line
  - [ ] New rows in DESIGN.md's SDK table
- [ ] Step 4. Worker sessions, mailbox and fallbacks
  - [ ] App: `services/mailbox.ts`, `sessions/orchestrator.ts`, `sessions/protocol.ts` (the two protocol blocks); `harness.call` through `runner-hub.ts` and `planner/traffic.ts`; `startMain()` split so that workers start the same way
  - [ ] The six tools; a message goes into the open session or resumes a closed one; reports and questions in tags that their content cannot close (`dataBlock()` of `planner/input.ts`, shared)
  - [ ] A worker is `done` after its report and `idle` after `ask_parent`; spawning a key twice never makes a second session
  - [ ] No report: one reminder, then `partial` from the last message. Error or max turns: `blocked`. The task budget (gap 7)
  - [ ] Tests with the fake runner: spawn, report, main continues; question and answer; follow-up; each fallback; an app restart before delivery; the same call twice
- [ ] Step 5. The queue
  - [ ] `sessions/queue.ts`, a pure function tested as a table: `depends_on` (the reports' summaries at the end of the brief), slots, write lock, the 5-hour limit (`holdNewWorkers()`), Ollama down, runner away
  - [ ] Lock and slots are read from session statuses in the database, so a restart cannot leave one behind; checked after every change, and every 30 seconds while something waits
  - [ ] Stop task clears the queue; queued sessions survive a restart; a limited session goes back through the queue
  - [ ] Measured: memory of several open sessions in the runner (limit 4 GB)
- [ ] Step 6. Plans with workers
  - [ ] `PLANNER_MAX_WORKERS` and `SinglePlan` go: the schema (`maxItems`), the Planner's input and `validatePlan()` use `workers.max_per_plan`; worker keys have only letters, digits, `-` and `_`
  - [ ] Confirm accepts workers, each with the auto-accept toggle of its row
  - [ ] New task lists the worker agents too (`plannerAgents()` in `pages/new-task.tsx`)
- [ ] Step 7. Workers outside the plan
  - [ ] `plan_delta` in `PendingApproval` and `ApprovalDecision`; a card in `card-tray.tsx`, also for "รอฉันกด"; the answer reaches main as a message
  - [ ] It always waits for the user, also with auto-accept on; it survives a restart, and Stop closes it
  - [ ] `pages/task-view.tsx` takes every card but `budget` to have a `toolUseId`; this one has none
- [ ] Step 8. UI, after `docs/ui/Running.dc.html` and `States.dc.html`
  - [ ] Session line: planned workers before they start, why a worker waits, "รอคำตอบจาก main", how it reported
  - [ ] Transcript: report cards (summary, status, cost, time, open issues, full report on demand, a link to the worker), briefs, questions, answers, progress lines
  - [ ] Rail: the lamp and text as decided (`taskLamp()` in `packages/shared/src/status.ts`)
- [ ] Step 9. Final check
  - [ ] New checks in `checks/` on the built images with the fake API: the Definition of done, lock order, missing report, a restart in the middle, Stop, undo after `rm -rf`
  - [ ] Every new screen in both themes and in a narrow window, no CSP error; Phase 2's checks still pass
  - [ ] The user's run with the real token

Definition of done (DESIGN.md, roadmap): main splits into 2 workers with `depends_on` and gets every report; a worker can ask main; a spawn outside the plan needs approval.

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, each new behaviour was broken once to see a test fail, DESIGN.md and this file are updated, and the step is committed on `phase-3` (only its files: never `.env`, never `agents/`, nothing pushed). A contract change updates its callers and test helpers in the same commit. Then stop, with a handoff prompt and a short list of what to check by hand in the browser.

## Now

- Done: the plan, approved by the user; the Phase 2 log closed; `main` fast-forwarded to `phase-2`; this file.
- In progress: none.
- Next: step 0, in a fresh session.
- Decisions not in DESIGN.md: all of "Decisions of 2026-12-14". Step 1 writes them there.
- Open:
  - The user's containers on port 3000 still run images from before Phase 2's step 8: they started at 18:40 on 2026-12-13, and the page they serve has no plan history (checked 2026-12-14, with the newest image as the control). So a check of step 8 on port 3000 did not show step 8. `docker compose up -d` takes the new images.
  - The user's `agents/coder/AGENT.md` still has the old comment on its `permission_mode` line; only the template was corrected.
  - Until P5, Bash can open other sessions' folders when the path is not written in full (the ways are listed under the Security table of DESIGN.md). With auto-accept on, Bash can also read other workspaces when the classifier lets it, and Bash and `WebFetch` can send data out.
  - Nobody has seen the classifier judge a read of another workspace, or block a real command.
  - Saved output of MCP tools is not tested; the file names are from the CLI's code.

## Found while planning

Read in the code and in SDK 0.3.337 (CLI 2.1.337), not run, unless it says measured:

- Claude Code sends the tool use id of an MCP call as `_meta["claudecode/toolUseId"]`, and the MCP SDK hands `_meta` to a tool handler as `extra._meta`. Not proven for an in-process server. A call id made by the runner would do as well.
- The SDK's types call `system/session_state_changed` with state `idle` the authoritative turn-over signal. The CLI sends it only with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` in its env.
- `SDKUserMessage` has a `priority` (`now`, `next`, `later`). What a message without one does in the middle of a turn is for step 3 to measure.
- `taskLamp()` sees main only: a task whose worker is `limited` while main is idle would be green today.
- Measured 2026-12-14: none of the user's three workspaces (`demo`, `my-project`, `soar`) has a commit, so git cannot bring a deleted file back there. They are small (24 files at most).

## Stop points

- Step 3: if the CLI treats the harness tools, or a message in the middle of a turn, differently from DESIGN.md, stop and tell the user.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.
- Any step: if the auto mode classifier blocks an edit or a command, do not work around it and do not reword it. Stop, name the file or command and the reason, and wait.
- Any SDK upgrade: if the CLI in gateway mode requests a path outside the gateway's allowlist (the contract test fails), stop and tell the user before choosing what to do. With 0.3.337 it does not.

## Notes for later phases

Carried over from Phase 2. The ones for P3 name their step.

- P3, step 6: New task's list "Agents ที่ Planner เลือกได้" shows only agents that can be main (`plannerAgents()` in `pages/new-task.tsx`), because P2 plans are single. Add the worker agents.
- P3, step 6: lift the P2 limits (workers in the Planner's schema, the input line "orchestration is not available yet", `maxWorkers`, Confirm with workers). Phase 2 measured with `maxItems: 0` that Claude Code itself refuses an answer with more, so `workers.max_per_plan` can go into the schema the same way (SDK row 20).
- P3, step 5: a running Planner does not count toward `sessions.max_concurrent` (DESIGN.md "Planner", P3 prompt).
- P3, step 1, and again P5: the reviewer's `npm test`. P5 looks at it again when the sandbox works (DESIGN.md "`npm test` ของ `reviewer`" and both prompts).
- P4, local jobs: write their usage with `usage.kind = local_job` (migration 0003). The Planner's numbers count only `planner` rows, so a local job that names a task is not charged to the Planner.
- P4: the "average planner cost" hint in New task, from the Usage data.
- P5, `PreToolUse` hook: it allows only `/workspaces` and the session's own `/sessions/<session id>` (DESIGN.md, P5 prompt).
- P5, fork: the transcript has to be copied into the new session's folder first.
- P5, Bash isolation: the SDK's `sandbox` option was checked in the runner image and works there without forcing permission mode `default`. The measurements and open points are in DESIGN.md (P5 prompt, commit 1d58c39). Show the user the choices before building it.

## Log

### Planning
- Files: this file. On `phase-2`, before the fast-forward: the Phase 2 log closed (0917841).
- Tests, as the baseline before any code change (2026-12-14): typecheck and lint pass; 1,098 tests pass in 59 files. The check scripts were not run; step 0 does that from their new place.
