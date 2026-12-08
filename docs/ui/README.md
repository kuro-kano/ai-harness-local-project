# Harness UI mockups

Reference screens for DESIGN.md "UI/UX design". The rendered canvas is the "Harness UI" design artifact on claude.ai.

| File | Screen |
| --- | --- |
| Main.dc.html | Task view with a plan waiting for confirmation |
| Running.dc.html | Task view while main and workers run: approval tray, worker report, details panel |
| NewTask.dc.html | New task page, including "skip Planner" |
| Usage.dc.html | Usage page: plan limits (5-hour and weekly), 14-day API-equivalent cost, cost by model or agent, cost by task |
| States.dc.html | Status lamps, cards (approval, question, budget, plan limit, error), tool rows, color and type tokens |

Every screen has a `theme` tweak: `dark` (Midnight, default) or `light` (Daylight). Colors are CSS variables on `.app`, defined at the top of each file.

These are design-canvas files: markup with inline styles, `{{ }}` bindings, and a small `Component` class that holds the sample data and UI states. Read them for layout, copy, spacing and states, then build the real UI with the stack in DESIGN.md. All numbers and tasks in them are made up.

Where a mockup and DESIGN.md differ, DESIGN.md wins. Main and Running still show the right-hand details panel; the app has a status strip above the composer with a details popover instead.
