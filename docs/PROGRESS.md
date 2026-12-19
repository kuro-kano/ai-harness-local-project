# Progress: Phase 3 (Orchestration)

Branch: `phase-3` (from `main` at 0917841). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/pasted-content-id-2b0a-start-steady-breeze-of-74eea040-9fbe-4396-bcc9-21422e0b3c20.md` (version 4, approved 2026-12-14).

## Phase 2

- Done: steps 0 to 9 and parts A to G before step 8. The user reported on 2026-12-14 that the browser check of step 8 and the run with the real token passed.
- The full Phase 2 log is in git: `git show 0917841:docs/PROGRESS.md`.

## The user's additions to the plan

Asked for on 2026-12-14, before the approval. Rows 1 to 7 came first. Rows 8 to 11 came after the check of the first seven. "Today" is the code at 0917841.

| # | Addition | Today | Where |
| --- | --- | --- | --- |
| 1 | Worker rows start with auto-accept off. Only the user turns it on | The Planner has no field for it (`PlanWorker` is a strict object), and every new version of a plan starts with all switches off. No test that a started worker follows its switch | Gaps 1 and 11, steps 4, 6, 7 |
| 2 | Git runs nothing that the workspace's config names | `gitFiles()` has `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`, `core.fsmonitor=false` and a marker test. `core.hooksPath` is missing | Step 2 |
| 3 | A snapshot is taken after the turn has the write lock. Worker turns that can write get one too | Not there | Steps 4, 5 |
| 4 | Snapshots skip `node_modules`, `.git` and the like. One is measured on a workspace with `node_modules` | `walkFiles()` skips `.git`, `node_modules` and `.harness`. `gitFiles()` does not | Step 2 |
| 5 | The reviewer gets coder's test results: the command and the counts are in the report's summary, and the Planner makes the reviewer depend on coder | Not there | Steps 1, 6 |
| 6 | The check scripts are searched for passwords, tokens and absolute paths before the commit | No real secret in them (see "Found while planning") | Step 0 |
| 7 | A session that a crash left `running` cannot hold the lock or a slot forever | Half there | Gap 10, steps 5, 9 |
| 8 | Snapshots do not depend on `.gitignore`, and the one for new workspaces names `node_modules` | It names only `.harness/` | Step 2 |
| 9 | Scripts: the password comes from an env var, paths are relative to the script, and at most 8 characters of a token are logged | A fixed password, three absolute paths, 40 characters | Step 0 |
| 10 | A snapshot that takes more than 30 seconds is stopped and thrown away | No snapshots yet | Step 2 |
| 11 | Dropped snapshots are really deleted, and the size after 60 snapshots is measured | No snapshots yet | Step 2 |

## Decisions of 2026-12-14

Approved by the user with the plan. Step 1 wrote them into DESIGN.md (mostly "Worker, คิว และ write lock" and "ย้อนไฟล์ (undo)").

The user's answers:

- **Task lamp**: follows main, because a failed worker sends main a `blocked` report. Amber when nothing else in the task is running and a worker was stopped or hit the plan limit; the line below names that worker.
- **Reviewer's `npm test`**: `dontAsk` without a rule for it, so it is refused at once. Coder runs the tests, and the reviewer gets the results from coder's report. With auto-accept on in the Plan card the classifier decides.
- **Undo**: snapshots in a git folder of the harness under `sessions/`, before every turn that can write, with a restore screen. Not a ref in the workspace's own `.git`.
- **`coder` keeps `acceptEdits`**: `rm -rf`, `mv` and the like inside the workspace run without a card (DESIGN.md "ความต่างของ SDK" row 34). For the Security table.

Gaps in DESIGN.md that the plan fills:

1. `spawn_worker(key, brief?, agent?)`: for a key outside the plan main names an agent. Without one, the tool answers with the agents that can be workers. Model, effort and budget come from that agent; the user approves or refuses. For a key in the plan `agent` is refused, so main cannot put another agent behind a switch that the user turned on.
2. "รอฉันกด" (`run: manual`) uses the same card: it comes when main wants that worker, and the worker starts after the OK. No extra endpoint.
3. A `blocked` report does not start the workers that depend on it (DESIGN.md now says that any report does). Main is told, and can retry the first worker or start the next one anyway by calling `spawn_worker` again. If main does neither and nothing else runs, the task lamp is amber too.
4. Write lock: one session at a time per workspace, for each turn, across tasks, main included. It is free again when Claude Code has really ended the turn, also after Stop or at a budget card. The user's own message to a session that can write waits too: "รอคิว" and what it waits for.
5. Slots: `sessions.max_concurrent` counts every session in a turn. Only workers wait for a slot, main never does. A running Planner does not count.
6. While main is stopped or in error, reports wait in the mailbox and arrive with the next message or Resume. Stop stays stop.
7. Raising the task's budget on one card continues every session that this cap stopped.
8. Every new main gets the harness tools, also with a single plan or without the Planner. Sessions from before P3 get none.
9. The end of a turn is the SDK's `session_state_changed: idle`, not `result`, so the lock is not given away while Claude Code still has a message in line. Step 3 measures it first.
10. After a crash app resets nothing at its own start, because when only app restarts, the runner's sessions are still writing. The queue starts nothing until the runner has connected and said which sessions it has and which are in the middle of a turn. Then:
    - `running`, but the runner does not have it: `interrupted`, its tool cards close, lock and slot are free, and the user presses Resume. This exists (`SessionManager.hello()`).
    - `running`, the runner has it, but its turn is over: `idle` at once. New.
    - `queued`: stays in the queue and starts when it may.
11. Auto-accept of workers: off at the start. Only the user turns it on, in the Plan card or later on the session itself. It does not pass from main to its workers, the Planner and main cannot set it, and a worker outside the plan always starts with it off.

Told to the user, nothing to build: every seeded worker agent has `Write` or `Bash`, so in one workspace workers run one at a time. Without `Write`, researchers could run side by side (an edit on the Agents page).

## Steps

- [x] Step 0. Check scripts into the repo
  - [x] `checks/` with `stack.sh`, `override.yaml`, `lib.mjs`, `fake-api.mjs`, `dod.mjs`, `ui.mjs`, `accept-edits.mjs` and `sheets.mjs` from `/home/kaano/harness-p2-step9/`, a short README, and no phase in the names
  - [x] The fixed password goes: the scripts read `HARNESS_PASSWORD` from the env, and `stack.sh fresh` makes a random one for each throwaway stack
  - [x] The three absolute paths (`/home/kaano/harness` in `stack.sh`, `ui.mjs`, `sheets.mjs`) are relative to the script
  - [x] `fake-api.mjs` logs at most the first 8 characters of a token, not counting `Bearer `. `dod.mjs:42` compares a longer start and changes with it: `sk-ant-a` is an API key, `sk-ant-o` the plan token
  - [x] Before the commit: a search for passwords, tokens, keys, names and absolute paths, in the files and again in what is staged; the result in this file
  - [x] Output in `checks/out/`, ignored by git and ESLint; `checks/` in `.dockerignore`; console and browser globals allowed there in `eslint.config.js`
  - [x] Proof on freshly built images: the same results as in Phase 2 (`dod.mjs` 100 of 100, `ui.mjs` 54 of 54)
  - [x] The old folder stays, untouched: the user deletes it
- [x] Step 1. Decisions into DESIGN.md, reviewer and coder
  - [x] DESIGN.md, in Thai: everything under "Decisions of 2026-12-14", the Security row for `acceptEdits`, the lamp table, the closed "Open item" lines of the P3 prompt
  - [x] `apps/app/assets/agents/reviewer/AGENT.md`: `dontAsk`, and a description that no longer promises tests (the Planner reads it). It takes the test results from its brief, says whose they are, and says when there are none
  - [x] `apps/app/assets/agents/coder/AGENT.md`: the summary of its report has the test command and how many passed and failed, or says that no tests ran. When coder is main and starts a reviewer, the same line goes into the brief
  - [x] The same edits in the user's `agents/reviewer` and `agents/coder`, not committed (approved with the plan), and the old comment on `permission_mode` in the user's coder corrected
  - [x] Contract test "the seeded reviewer": `git diff` and read-only commands run, `npm test` is refused without a card
  - [x] The user's OK on the DESIGN.md diff (2026-12-19, with two fixes and two open items)
- [ ] Step 2. Undo (early, because it protects the workspaces while the rest is tested)
  - [ ] Runner, `apps/runner/src/snapshots.ts`: a git folder per workspace in `/sessions/snapshots/`, the files of `gitFiles()` and `walkFiles()` in `workspace.ts`, byte for byte, nothing new when nothing changed; the newest 50 per workspace; files over 50 MB are skipped and named
  - [ ] Git runs nothing from the workspace: one helper for every git call, `gitFiles()` included, with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `-c core.fsmonitor=false`, `-c core.hooksPath=/dev/null`, `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL`. Only `ls-files` reads the workspace's `.git`
    - [ ] Tests with a marker file that must not exist after a snapshot and a restore: `core.fsmonitor`, a hook through `core.hooksPath`, a filter named in `.gitattributes`, a partial clone. A control run without the protection makes the marker. Also with the runner image's git 2.39.5
  - [ ] Skipped at any depth, whatever `.gitignore` says and `gitFiles()` lists: `.git`, `.harness`, `node_modules`, `.pnpm-store`, `.venv`, `venv`, `__pycache__`, `.tox`, `.next`, `.nuxt`, `.turbo`, `.gradle`, and the caches of mypy, pytest and ruff. One list (today `SCAN_SKIP`), also for the Planner's file list. `dist`, `build`, `target` and `vendor` are saved unless git ignores them
    - [ ] Test: a workspace whose `.gitignore` does not name `node_modules`, with one file in it even tracked by git. The snapshot holds nothing from that folder
  - [ ] The `.gitignore` that `workspace.create` makes names `node_modules/` next to `.harness/`. A folder that already has one only gets `.harness/`, as today
  - [ ] RPC to snapshot, list, compare and restore; a snapshot before each writing turn in `SessionManager.startMain()` and `#deliver()`. If it fails, the turn goes on and the transcript says so
  - [ ] 30 seconds for the whole snapshot. Then the runner stops git and throws the snapshot away, and answers app only when the git process is gone; the turn goes on after that answer. The entry in the list is the very last command, so a snapshot cut off by the limit or by a crash never shows up. No lock file is left behind
    - [ ] Test: a slow snapshot is cut off, the turn goes on, the restore list has no entry for it, and the next snapshot works
  - [ ] Past 50 the oldest go, and `git prune` through the same helper deletes the objects that only they held, and what a cut-off snapshot had saved. No automatic gc in any call (`gc.auto=0`, `maintenance.auto=false`). One thing at a time per workspace: snapshot, restore and prune never overlap. The turn does not wait for the prune
    - [ ] Test: after 60 snapshots the list has 50, an object that only a dropped one held is gone, and the oldest one left can still be restored
  - [ ] One shared helper for "can write" (`Write`, `Edit`, `NotebookEdit` or `Bash` in the tools), for the lock of step 5 too
  - [ ] Restore screen from the ⋯ details: the changes since, files to tick (deleted ones are ticked); it saves the current state first, and is refused while a session that can write is at work there
  - [ ] `session-files.ts`: the Bash check knows the snapshots folder
  - [ ] Measured in the runner image, into this file, on a copy of this repo with its `node_modules` (about 42,000 files, 850 MB): time and size of the first snapshot, one after a change, one with nothing changed, and the first again without `node_modules` in `.gitignore`. The size of the snapshots folder after 60 snapshots, with a change before each
  - [ ] "Not covered" in DESIGN.md: ignored files (`.env`), the skipped folders (install or build them again), `.git` itself with its commits and branches (`rm -rf .git` still asks), nested repositories, files made and deleted within one turn
- [ ] Step 3. Harness tools in the runner
  - [ ] Shared: `harness-tools.ts` (names, inputs, descriptions per role), `SessionConfig.harness` (optional: older snapshots have none), a call id in `HarnessCallParams`
  - [ ] Runner: one `createSdkMcpServer` per session (`alwaysLoad: true`), and `AppChannel.harnessCall()`, which sends the same call again after a reconnect, like `requestPermission()`
  - [ ] Contract tests with the real CLI: tools in the first request; no card in `default`, `acceptEdits`, `dontAsk` and `auto`; still there after a resume; main and worker see only their own
  - [ ] Measured with the real CLI: a message sent during a tool call reaches the model; the turn-over event comes only when no message is left in line
  - [ ] New rows in DESIGN.md's SDK table
- [ ] Step 4. Worker sessions, mailbox and fallbacks
  - [ ] App: `services/mailbox.ts`, `sessions/orchestrator.ts`, `sessions/protocol.ts` (the two protocol blocks); `harness.call` through `runner-hub.ts` and `planner/traffic.ts`; `startMain()` split so that workers start the same way
  - [ ] The six tools; a message goes into the open session or resumes a closed one; reports and questions in tags that their content cannot close (`dataBlock()` of `planner/input.ts`, shared)
  - [ ] Worker turns that can write get a snapshot first: the first brief, a follow-up, an answer from main, Resume. Tests: each of these has one, and a worker that cannot write has none
  - [ ] `spawn_worker` refuses `agent` for a key in the plan, and has no input for auto-accept. Test for both
  - [ ] A worker is `done` after its report and `idle` after `ask_parent`; spawning a key twice never makes a second session
  - [ ] No report: one reminder, then `partial` from the last message. Error or max turns: `blocked`. The task budget (gap 7)
  - [ ] Tests with the fake runner: spawn, report, main continues; question and answer; follow-up; each fallback; an app restart before delivery; the same call twice
- [ ] Step 5. The queue
  - [ ] `sessions/queue.ts`, a pure function tested as a table: `depends_on` (the reports' summaries at the end of the brief), slots, write lock, the 5-hour limit (`holdNewWorkers()`), Ollama down, runner away
  - [ ] A writing turn goes lock, snapshot, message, in this order. A restore takes the lock too. Tests: the order, and that a waiting turn's snapshot holds what the turn before it wrote
  - [ ] Nothing holds a lock or a slot forever (gaps 4 and 10): both are worked out from the statuses in the database and from what the runner says is in a turn, for which `runner.hello` and what follows it are extended. Checked after every change, and every 30 seconds while something waits
    - [ ] Tests with the fake runner: each case of gap 10, and Stop while Claude Code is still finishing
  - [ ] Stop task clears the queue; queued sessions survive a restart; a limited session goes back through the queue
  - [ ] Known limit, in DESIGN.md: a command that an agent leaves running in the background can still write after its turn, without the lock
  - [ ] Measured: memory of several open sessions in the runner (limit 4 GB)
- [ ] Step 6. Plans with workers
  - [ ] `PLANNER_MAX_WORKERS` and `SinglePlan` go: the schema (`maxItems`), the Planner's input and `validatePlan()` use `workers.max_per_plan`; worker keys have only letters, digits, `-` and `_`
  - [ ] Confirm accepts workers, each with the auto-accept toggle of its row
    - [ ] Tests: a Planner answer that tries to set it is refused; a fresh plan has every worker switch off; with only main on, the reviewer still starts in `dontAsk`; with only `w1` on, only `w1` starts in `auto`
  - [ ] The Planner's instructions (`apps/app/assets/prompts/planner.md` and the same block in DESIGN.md): a reviewer that runs after a coder lists it in `depends_on`, because that is how it gets the test results. Only the real token shows whether the Planner follows it
  - [ ] New task lists the worker agents too (`plannerAgents()` in `pages/new-task.tsx`)
- [ ] Step 7. Workers outside the plan
  - [ ] `plan_delta` in `PendingApproval` and `ApprovalDecision`; a card in `card-tray.tsx`, also for "รอฉันกด"; the answer reaches main as a message
  - [ ] It always waits for the user, also with auto-accept on; it survives a restart, and Stop closes it
  - [ ] The worker it starts has auto-accept off, also when main has it on. Test
  - [ ] `pages/task-view.tsx` takes every card but `budget` to have a `toolUseId`; this one has none
- [ ] Step 8. UI, after `docs/ui/Running.dc.html` and `States.dc.html`
  - [ ] Session line: planned workers before they start, why a worker waits, "รอคำตอบจาก main", how it reported
  - [ ] Transcript: report cards (summary, status, cost, time, open issues, full report on demand, a link to the worker), briefs, questions, answers, progress lines
  - [ ] Rail: the lamp and text as decided (`taskLamp()` in `packages/shared/src/status.ts`)
- [ ] Step 9. Final check
  - [ ] New checks in `checks/` on the built images with the fake API: the Definition of done, lock order, missing report, Stop, undo after `rm -rf`
  - [ ] Restart check with `docker kill`, while one worker writes and a second waits for the lock
    - [ ] Both containers, and the runner alone: the first worker becomes `interrupted`, the second gets the lock and starts by itself, and Resume finishes the first
    - [ ] App alone: the first worker goes on, and the second starts when it is done
    - [ ] App alone, just as a turn ends: the session is `idle` soon after the start, not only after the idle timeout
  - [ ] Every new screen in both themes and in a narrow window, no CSP error; Phase 2's checks still pass
  - [ ] The user's run with the real token. It also shows whether the Planner makes the reviewer depend on coder, and whether coder's summary has the test counts

Definition of done (DESIGN.md, roadmap): main splits into 2 workers with `depends_on` and gets every report; a worker can ask main; a spawn outside the plan needs approval.

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, each new behaviour was broken once to see a test fail, DESIGN.md and this file are updated, and the step is committed on `phase-3` (only its files: never `.env`, never `agents/`, nothing pushed). A contract change updates its callers and test helpers in the same commit. Then stop, with a handoff prompt and a short list of what to check by hand in the browser.

## Now

- Done: the plan (version 4, approved), steps 0 and 1, and two fixes before step 2 (the fake app pings, the reviewer has no rule for `git diff`).
- In progress: none.
- Next: step 2 (undo), in a fresh session.
- Decisions not in DESIGN.md: none of "Decisions of 2026-12-14". The details of the user's additions go in with the step that builds them.
- Open:
  - For step 2, asked for by the user on 2026-12-19: the git calls of the undo helper must never read the workspace's `.git/config` or run programs that it names. Compared with the plan on 2026-12-19, nothing in the plan changed. The user decides on the three gaps before they are built:
    - Covered: a git folder of its own under `sessions/`, no system or global config (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`), and marker tests after a snapshot and after a restore for `core.fsmonitor`, a hook, a filter named in `.gitattributes` and a partial clone.
    - Gap 1: the plan lists the files with `gitFiles()`, whose `ls-files` uses the workspace's `.git` and so reads its config ("Only `ls-files` reads the workspace's `.git`"). It is told to run nothing from it, but "never read" is not met.
    - Gap 2: no test has a symlink that points outside the workspace, for a snapshot or for a restore.
    - Gap 3: the hostile config of the tests has no `diff.external` and no textconv. That matters if the restore screen compares with `git diff`.
  - Git of every agent runs programs that the workspace's `.git/config` names (`core.fsmonitor`, `diff.external`, textconv, clean filters), without a card, also for the reviewer. What protects today is that nobody writes that file without a card: `coder` in `acceptEdits` got one for each of 25 commands (not tried with auto-accept on), and the reviewer's `--output` is refused. DESIGN.md has it in the Security table.
  - Idea to evaluate later, not to build now (the user, 2026-12-19): `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>` in each session's environment, to turn off `core.fsmonitor` and `diff.external`. It would not cover textconv and clean filters, because the repository chooses the names of those settings.
  - `coder`'s `npm test` still asks in `acceptEdits`, so a `coder` that runs as a background worker can stall on that card. Ways out: turn on auto-accept for that worker, or `coder` reports that no tests ran and why.
  - The user said on 2026-12-14 that the stack on port 3000 runs the current build and that the browser check of Phase 2's step 8 passed there. Step 0 built the images again from the same code (every layer from the cache), so the tags have a new id: the next `docker compose up -d` will probably make the two containers new. Nothing in them changes.
  - Until P5, Bash can open other sessions' folders when the path is not written in full (the ways are listed under the Security table of DESIGN.md). With auto-accept on, Bash can also read other workspaces when the classifier lets it, and Bash and `WebFetch` can send data out.
  - Nobody has seen the classifier judge a read of another workspace, or block a real command.
  - Saved output of MCP tools is not tested; the file names are from the CLI's code.

## Found while planning

Read in the code and in SDK 0.3.337 (CLI 2.1.337), not run, unless it says measured.

About the user's additions:

- **The lock and Stop**: `#halt()` (Stop) and `#enforce()` (budget card) in `apps/app/src/sessions/manager.ts` change the status before Claude Code has ended the turn. A lock that only reads statuses would be given away too early (gap 4).
- **After a crash**: `hello()` in the same file makes a `running` session `interrupted` when the runner does not list it. One that is listed stays `running`, also when its turn is over, because `runner.hello` does not say which sessions are in a turn. Only the idle timeout frees it (10 minutes, up to 24 hours by the setting). It happens when app dies before it has read the end of the turn, which the runner had already sent.
- **`node_modules`**: `gitFiles()` lists it unless a `.gitignore` names it; only `scanWorkspace()` filters it out (`SCAN_SKIP`). `ensureGitignore()` writes `.harness/` and nothing else.
- **One more way for git to start a program**: in a repository set up as a partial clone, git fetches a missing object by itself, and the config names the program for that (`remote.<name>.uploadpack`, `core.sshCommand`). From git's documentation, not tried. `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL` should stop it.
- **Auto-accept**: main could have named another agent for a worker whose switch the user turned on (gap 1).
- **Reviewer**: when coder is main and starts a reviewer itself, no report carries the test results, so they have to go into the brief.
- **The check scripts** have no real secret: the tokens are fake, and they and the TLS key are made at run time. They do have a fixed password for the throwaway stack (`lib.mjs`, `stack.sh`), `/home/kaano/harness` (`stack.sh`, `ui.mjs`, `sheets.mjs`), and a log with the first 40 characters of every token (`fake-api.mjs`).
- Measured on this machine with git 2.53, listing only, this repo with its `node_modules`: 44,837 files in 0.18 s when nothing is ignored, 458 in 0.006 s when git is told to skip the folders.

Other things:

- Claude Code sends the tool use id of an MCP call as `_meta["claudecode/toolUseId"]`, and the MCP SDK hands `_meta` to a tool handler as `extra._meta`. Not proven for an in-process server. A call id made by the runner would do as well.
- The SDK's types call `system/session_state_changed` with state `idle` the authoritative turn-over signal. The CLI sends it only with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS` in its env.
- `SDKUserMessage` has a `priority` (`now`, `next`, `later`). What a message without one does in the middle of a turn is for step 3 to measure.
- `taskLamp()` sees main only: a task whose worker is `limited` while main is idle would be green today.
- Measured 2026-12-14: none of the user's three workspaces (`demo`, `my-project`, `soar`) has a commit, so git cannot bring a deleted file back there. They are small (24 files at most) and have no `node_modules`.

## Ideas for building

Worked out while planning, not decisions and not tested:

- Step 2: a snapshot is a tree and a ref under `refs/snapshots/`. For byte for byte, `info/attributes` in the harness's git folder turns off `text`, `filter`, `ident` and `working-tree-encoding`. Entries of `ls-files` that end in `/` are nested repositories. `execProcess()` rejects after a timeout only once the process has closed, which is what the 30-second rule needs.
- Step 4: a worker owes a report when the newest mailbox row between it and main goes to the worker; the user's own messages to a worker do not count. After a failed start `#userMessages()` has to send the brief again.
- Step 5: a `queued` session always has a mailbox row that was not delivered. The status is set to `running` before the start, which takes a moment. What the runner says about turns has to arrive after its buffer was sent, or it overtakes a `result` or a `session.ended` in there.
- Step 7: the card belongs to main. Main is `waiting` between turns while it is open, and the task is blue as soon as it opens.

## Stop points

- Step 3: if the CLI treats the harness tools, or a message in the middle of a turn, differently from DESIGN.md, stop and tell the user.
- Any step: if a library's real API disagrees with DESIGN.md, stop and tell the user.
- Any step: if the auto mode classifier blocks an edit or a command, do not work around it and do not reword it. Stop, name the file or command and the reason, and wait.
- Any SDK upgrade: if the CLI in gateway mode requests a path outside the gateway's allowlist (the contract test fails), stop and tell the user before choosing what to do. With 0.3.337 it does not.

## Notes for later phases

Carried over from Phase 2, with one new note for P4. The ones for P3 name their step.

- P3, step 6: New task's list "Agents ที่ Planner เลือกได้" shows only agents that can be main (`plannerAgents()` in `pages/new-task.tsx`), because P2 plans are single. Add the worker agents.
- P3, step 6: lift the P2 limits (workers in the Planner's schema, the input line "orchestration is not available yet", `maxWorkers`, Confirm with workers). Phase 2 measured with `maxItems: 0` that Claude Code itself refuses an answer with more, so `workers.max_per_plan` can go into the schema the same way (SDK row 20).
- P3, step 5: a running Planner does not count toward `sessions.max_concurrent` (DESIGN.md "Planner", P3 prompt).
- P5: the reviewer's `npm test`, looked at again when the sandbox works (DESIGN.md "`npm test` ของ `reviewer`" and the P5 prompt).
- P4, shortening reports: the `compress` prompt keeps every file path, number and open issue. It has to keep the test command too, because the reviewer needs it. New on 2026-12-14.
- P4, local jobs: write their usage with `usage.kind = local_job` (migration 0003). The Planner's numbers count only `planner` rows, so a local job that names a task is not charged to the Planner.
- P4: the "average planner cost" hint in New task, from the Usage data.
- P5, `PreToolUse` hook: it allows only `/workspaces` and the session's own `/sessions/<session id>` (DESIGN.md, P5 prompt).
- P5, fork: the transcript has to be copied into the new session's folder first.
- P5, Bash isolation: the SDK's `sandbox` option was checked in the runner image and works there without forcing permission mode `default`. The measurements and open points are in DESIGN.md (P5 prompt, commit 1d58c39). Show the user the choices before building it.

## Log

### Planning
- Files: this file. On `phase-2`, before the fast-forward: the Phase 2 log closed (0917841). On `phase-3`: 3f807ed had the first version of the plan, this file now has version 4.
- Tests, the baseline before any code change (2026-12-14, on 3f807ed): typecheck and lint pass; 1,098 tests pass in 59 files, none skipped. The check scripts were not run; step 0 does that from their new place.

### Step 0: Check scripts into the repo
- Files: `checks/` (new: `README.md`, `stack.sh`, `override.yaml`, `lib.mjs`, `fake-api.mjs`, `dod.mjs`, `ui.mjs`, `sheets.mjs`, `accept-edits.mjs`), `.gitignore`, `.dockerignore`, `eslint.config.js`, this file.
- How to run them: `checks/README.md`. Each of `dod.mjs` and `ui.mjs` needs a fresh stack, and gets the password with `node --env-file=checks/out/stack/env`.
- Changed on the way in, besides what the plan names:
  - The stack's folder is always `checks/out/stack`. The old scripts took it from an env var `STACK`, and `fresh` runs `rm -rf` on `data`, `agents`, `workspaces` and `sessions` in there: a wrong value could have deleted the user's own folders.
  - `stack.sh` takes the six names of `.env.example` out of the environment before it calls compose, because compose prefers the shell's variables to `--env-file`. Tried with a marker in the shell: it is not in the stack's config; without this it is.
  - `up` has `--pull never`, the env file of the stack is readable by its owner only, and the compose project is `harness-check`.
  - Section titles that only made sense with the Phase 2 log ("step 8", "part E") say what they are about. No check was added, taken out or made weaker; `dod.mjs:42` compares the 8 characters exactly.
- The search for passwords, tokens, keys, names and absolute paths, before the commit:
  - In the files, and again in exactly what was staged: no password, token or key with a value, no name or email address, no path of this machine, no random string of 32 characters or more.
  - What it does find: `sk-ant-oat01-fake-` and `sk-ant-api03-fake-` in `stack.sh`, whose random part is made at run time; `sk-ant-a` and `sk-ant-o` as the prefixes that are compared; variable names; paths inside the containers.
  - The same search on the old scripts does find the fixed password and the absolute paths, so it works.
  - This file is in the commit too. It names the repo's folder, the old scripts' folder and the plan file with their full paths, as it did before this step, and so the user's login name. No secret is in it.
- The request log of the fake API after a whole `dod.mjs`: 149 requests, the longest credential has 8 characters, and none of the stack's five secrets is in the file, also not its first 12 characters.
- Images: `docker compose build`. Every layer came from the cache, because no code has changed since Phase 2's step 9, so these are the same layers that Phase 2 was checked on. The build context has no `checks/`, `agents/` or `.env` (looked at with a throwaway build).
- Proof, on the throwaway stack on port 3900: `dod.mjs` 100 of 100, `ui.mjs` 54 of 54 with the same 113 screenshots by name. `sheets.mjs` works. `accept-edits.mjs` gives what DESIGN.md row 34 of the SDK table says; `cp package.json /sessions/x.json`, which the row does not name, shows no card because the harness refuses it.
- Broken once: with 40 characters in the log again, `dod.mjs` has 98 of 100, and the two that fail are the two token checks.
- Tests: typecheck and lint pass; 1,098 tests pass in 59 files.
- The user's stack: the same two containers, not restarted. The throwaway stack is down and its folder deleted; the logs and screenshots of these runs are in `checks/out/`.
- Seen with this Docker (29.7.2, containerd image store): a build removes the record of the image that a running container came from. Such a container still restarts, stops and starts; tried on a tiny container, not on the user's.

### Step 1: Decisions into DESIGN.md, reviewer and coder
- Files: `docs/DESIGN.md`, `apps/app/assets/agents/reviewer/AGENT.md`, `apps/app/assets/agents/coder/AGENT.md`, `apps/runner/test/contract.test.ts`, `apps/app/test/agents.test.ts` (the table of seeded agents names the reviewer's mode), this file. Not in git: the user's `agents/reviewer/AGENT.md` and `agents/coder/AGENT.md`, now the same as the templates.
- DESIGN.md: two new sections, "Worker, คิว และ write lock" (gaps 1 to 6, 8 to 10) and "ย้อนไฟล์ (undo)". Gap 7 is under "การ์ด budget", gap 11 under "อนุมัติอัตโนมัติ", the lamp below its table. Lines that said otherwise are corrected where they stood, also in the P3 and P5 prompts.
- Two lines of the protocol block for main changed with gaps 1 to 3 (an agent for a key outside the plan, a blocked report). No code uses the block yet: step 4 does.
- Measured with the real CLI in `dontAsk`: `git diff` (also with `--stat` and through a pipe), `git status`, `git log`, `git show`, `ls`, `cat` and `grep` run. `npm test`, `git diff && npm test`, `node -e` and `touch` are refused, without a card.
- Broken once: with `permission_mode: default` the contract test and the table in `agents.test.ts` fail; with `Bash(npm test *)` in `allow` the contract test fails because the tests ran.
- After the user's review (2026-12-19): a row for a session that is still in its turn in the table "หลัง restart หรือล่ม", the protocol line on workers that the plan marks manual, and two open items (see "Now").
- Measured for the first open item, with the real CLI and the seeded agents, in a throwaway test that is not in the repo:
  - Programs that git ran without a card, for `reviewer` and `coder`: `core.fsmonitor` with `git status` and `git diff`; `diff.external` with `git diff`; with a `.gitattributes`, textconv with `git diff`, `git log -p` and `git show`, and a clean filter with `git diff`. Not at the start of a `coder` session, and not with a message that runs no command.
  - `coder` got a card for each of 25 commands that would change `.git/config`, `.git` itself, a hook or the config of a nested repository. Not tried: auto-accept on, and a program that the user allowed.
  - `reviewer`: `git diff --output=` made and overwrote files without a card, also `.git/config` and a file in another workspace. Without the rule `Bash(git diff *)`, `git diff`, `git diff --stat HEAD` and `git diff HEAD | head -20` still run, and `--output` is refused. `git -c …`, `GIT_EXTERNAL_DIFF=…`, `git config` and `>>` are refused with the rule too.
- Tests, run again after the review: typecheck and lint pass; 1,098 tests pass in 59 files. A first run, next to typecheck, lint and a second vitest, had 2 of them fail with "Not connected" (cause and fix: the next section); the run that counts had the machine to itself.

### Before step 2: contract tests ping like the real app (2026-12-19)
- Files: `apps/runner/test/fake-app.ts`, `apps/runner/test/connection.test.ts`, this file.
- Cause: the runner drops a connection after 75 seconds without a ping (`connection.ts`), and the fake app never pinged. Shown with throwaway tests that are not in the repo:
  - A real runner with nothing to do lost its connection after 75.1 s ("no heartbeat from app"), and the next request got "Not connected".
  - It only fails now and then because the runner is back about half a second later: only a request in that gap fails. With the limit at 10 s the old fake app lost the connection 8 times in one run of `contract.test.ts`, and every test still passed.
- Fix: the fake app does what `RunnerHub` does. It pings every 30 s and drops a socket that did not answer the ping before. The runner's limit is the same as before.
- After it: no drop with the limit at 10 s and a ping every 4 s, and none in 85 idle seconds with the real values.
- New test, 1 second long: a connection that goes on getting pings stays.
- Two copies of `contract.test.ts` at the same time disturb each other: "leaves nothing on the disk" looks in the shared temp folder of the machine.
- Tests: 1,099 pass in 59 files, once alone and once with typecheck and lint running next to them. Typecheck and lint pass.

### Before step 2: reviewer without the git diff rule (decided 2026-12-19)
- Files: `apps/app/assets/agents/reviewer/AGENT.md`, `apps/runner/test/contract.test.ts`, `apps/app/test/config-builder.test.ts` (it lists the rules of the seeded agents; `agents.test.ts` does not), `docs/DESIGN.md`, this file. Not in git: the user's `agents/reviewer/AGENT.md`, the same as the template.
- Measured with the real CLI in `dontAsk` without any rule:
  - Still run, without a card: `git diff`, `git diff --stat HEAD`, `git diff HEAD | head -20`, `git status --short`, `git log --oneline`, `git show HEAD`, `ls`, `cat`, `grep`.
  - Refused, without a card: `--output=ran.txt` of `git diff`, `git log -p` and `git show`; `git -c core.fsmonitor=…`, `git -c diff.external=…` and `GIT_EXTERNAL_DIFF=…`; `npm test`, also after `git diff &&`; `node -e` and `touch`. `.git/config` stays as it was.
  - Control: each refused command, run outside Claude Code in a copy of the test repository, does make `ran.txt`.
  - Still runs: programs that `.git/config` names, the same ones as with the rule.
- Broken once: with the rule back, the contract test fails at `git diff --output=ran.txt`, and both reviewer rows of `config-builder.test.ts` fail.
- Tests: typecheck and lint pass; 1,099 tests pass in 59 files.
