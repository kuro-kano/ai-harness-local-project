# Rules for working in this repo

- docs/DESIGN.md is the source of truth. If a library's real API disagrees with it, stop and tell me before deviating.

## Progress tracking
- At the start of each phase, write docs/PROGRESS.md: the phase's steps as a checklist.
- After each finished step, update it: done, in progress, next, plus files touched and test status.
- Report status only from docs/PROGRESS.md and the actual files, never from memory.

## After context compaction
If this conversation continues from a compaction summary:
1. Finish only the step that was in progress, and run its tests.
2. Update docs/PROGRESS.md.
3. Stop. Do not start the next step.
4. Reply with a handoff prompt for a fresh session in one code block, in this form:

   Continue Phase <N> of docs/DESIGN.md. Read docs/DESIGN.md and docs/PROGRESS.md first.
   Done: <steps>
   In progress: <none, or what is left>
   Next: <next step>
   Decisions not in DESIGN.md: <list>

## When you stop
When you stop work on a phase, end your report with a handoff prompt for the next session in this format. That means: a step is committed and waits for my check, the context was compacted, or you need a decision from me before you can go on. Answers to questions, reviews and audits do not need one.
