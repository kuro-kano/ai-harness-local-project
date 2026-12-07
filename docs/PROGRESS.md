# Progress: Phase 1 (Gateway + single session)

Branch: `phase-1` (from `phase-0`). Source of truth: docs/DESIGN.md.
Approved plan: `/home/kaano/.claude/plans/p1-gateway-robust-torvalds-of-fd19d3b6-e1b3-4913-b7b9-0b20fe27006d.md` (revision 2 with amendments 1 to 4, approved 2026-12-07).

## Steps

- [x] Step 0. Design doc and progress file
- [ ] Step 1. Shared contracts (`packages/shared`)
- [ ] Step 2. Model Gateway, usage, approvals and budget services, migration 0001
- [ ] Step 3. Runner SessionService and the contract test with the real CLI
  - [ ] Once the contract test has run, update DESIGN.md with the real results: the D3 allowlist, the `/proc` measurement and the contract-test column of the SDK table. Replace every "not measured yet" note (details under "Owed to DESIGN.md after step 3").
- [ ] Step 4. AGENT.md loader and option mapping
- [ ] Step 5. Session core
- [ ] Step 6. Subscription ledger, caps and plan limits
- [ ] Step 7. Workspace scan
- [ ] Step 8. UI
- [ ] Step 9. CSP, Docker and final check

After every step: `pnpm typecheck`, `pnpm lint` and `pnpm test` pass, this file is updated, and the step is committed on `phase-1` (only its files, never `.env`, nothing pushed).

## Now

- In progress: none.
- Next: step 1.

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
