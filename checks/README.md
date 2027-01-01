# Checks on the built images

Scripts run by hand at the end of a phase, next to `pnpm test`. They run the real images and the real Claude Code against a fake Anthropic API and a fake Ollama, on a throwaway stack: compose project `harness-check`, port 3900, its own folders, password and secrets. No real token is used, and a stack that runs on port 3000 is not touched.

Run them from the root of the repo, each on a fresh stack:

```bash
docker compose build

checks/stack.sh fresh
node --env-file=checks/out/stack/env checks/dod.mjs

checks/stack.sh fresh
node --env-file=checks/out/stack/env checks/ui.mjs

checks/stack.sh fresh
node --env-file=checks/out/stack/env checks/models.mjs

checks/stack.sh down
```

| File | What it does |
| --- | --- |
| `stack.sh` | `fresh` deletes the old throwaway stack and starts a new one, `down` stops it. Anything else goes to `docker compose`, e.g. `stack.sh logs app` |
| `override.yaml` | What differs from the repo's `compose.yaml`: the fake API as a third container, and no internet for the runner |
| `fake-api.mjs` | Plays `api.anthropic.com` and Ollama after a script of plans and turns. It runs in the stack |
| `dod.mjs` | The Planner's Definition of done through the API, with the plan token and with an API key |
| `ui.mjs` | The UI in headless Chromium: both themes, a narrow window, double clicks, the CSP. Takes screenshots |
| `models.mjs` | Every picker for a model and its effort, the list of models in Settings, whether the picked model is what runs, and what the Planner is told that it may pick. In headless Chromium, with screenshots. Takes the names of its parts: `settings`, `pickers`, `runs`, `showing`, `editor`, `fable`, `gone`, `switches`, `picks` |
| `sheets.mjs` | Puts the screenshots of `ui.mjs` and `models.mjs` on a few contact sheets, or only those whose names begin with its arguments: `sheets.mjs 52 53`. Needs no stack |
| `accept-edits.mjs` | Prints which Bash commands run without a card in `acceptEdits` (DESIGN.md "ความต่างของ SDK" row 34). Checks nothing |
| `lib.mjs` | What the scripts share |

- The password comes from `HARNESS_PASSWORD`. `stack.sh fresh` makes a random one for each stack and writes it, with the fake tokens, to `checks/out/stack/env`.
- All output is in `checks/out/`, which git ignores: `stack/` (the folders of the stack, and `fake/calls.jsonl` with every request the fake API got), `screenshots/` and `sheets/`.
- The fake API keeps at most the first 8 characters of a token.
- Chromium comes from Playwright: `pnpm exec playwright install chromium`, once.
