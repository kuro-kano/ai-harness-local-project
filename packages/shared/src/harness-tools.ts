import { z } from 'zod';
import type { SessionRole } from './enums.ts';
import { Report } from './plan.ts';

/**
 * The tools a session of the harness gets beside Claude Code's own (DESIGN.md "Harness tools"). The
 * runner offers them through an MCP server inside its own process and passes each call to app, which
 * answers at once. What has to wait comes back later as a message.
 */

/** The server's name: the model sees `mcp__harness__<tool>`, and no server in config/mcp.json may have it. */
export const HARNESS_SERVER = 'harness';

export const HarnessToolName = z.enum(['spawn_worker', 'message_worker', 'list_workers', 'report_progress', 'submit_report', 'ask_parent']);
export type HarnessToolName = z.infer<typeof HarnessToolName>;

/** As Claude Code names it, in calls, rules and cards. */
export const harnessToolId = (tool: HarnessToolName) => `mcp__${HARNESS_SERVER}__${tool}`;

/** It stands in the tags around reports and questions. */
export const WorkerKey = z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, "-" and "_"');

type HarnessTool = { description: string; input: z.ZodObject };

/**
 * What the model reads about each tool. Nothing here may change between turns: it is part of the
 * cached prefix. No tool says that it is read-only (the SDK's `readOnlyHint`): Claude Code would then
 * run the calls of one answer at the same time, and let them all through in plan mode.
 */
export const HARNESS_TOOLS = {
  main: {
    spawn_worker: {
      description:
        "Start a worker session of this task. A worker begins with an empty context and works in the background: the answer comes at once (started, queued or pending_approval), and its report arrives later as a message. For an approved worker the key is enough. Any other key also needs a brief, an agent and the user's approval; without an agent the answer lists the agents you can use.",
      input: z.object({
        key: WorkerKey.describe('The worker\'s key, such as "w1".'),
        brief: z.string().min(1).optional().describe('Everything the worker needs to know: it cannot see this conversation. Without it an approved worker gets the approved brief.'),
        agent: z.string().min(1).optional().describe('Only for a key that is not in the approved plan: the agent that runs the worker.'),
      }),
    },
    message_worker: {
      description:
        "Send a message to a worker of this task: a follow-up, or the answer to its question. It also wakes a worker that has finished. The answer says only that the message was delivered; what the worker does with it arrives later as a message.",
      input: z.object({ key: WorkerKey.describe("The worker's key."), text: z.string().min(1) }),
    },
    list_workers: { description: 'List the workers of this task and what each one is doing.', input: z.object({}) },
  },
  worker: {
    report_progress: {
      description: 'Show the user in one line how far you are. Nobody answers, and the main session does not see it.',
      input: z.object({ text: z.string().min(1) }),
    },
    submit_report: {
      description: 'Hand in your report, once, when the work is finished or you cannot go on. Then stop.',
      input: z.object({
        status: Report.shape.status.describe('done: everything in the brief. partial: some of it, the rest is in open_issues. blocked: you could not do the work.'),
        summary: Report.shape.summary.min(1).describe('In English, at most 300 words: what you did and found, with the numbers that matter.'),
        artifacts: Report.shape.artifacts.describe('Paths of the files you created or changed.'),
        open_issues: Report.shape.open_issues.describe('What is left to do or to decide.'),
      }),
    },
    ask_parent: {
      description: 'Ask the main session something you need to know before you can go on. Then end your turn: the answer arrives as your next message.',
      input: z.object({ question: z.string().min(1) }),
    },
  },
} as const satisfies Record<SessionRole, Partial<Record<HarnessToolName, HarnessTool>>>;

/**
 * In plan mode these two keep their approval card, because they make other sessions act before the
 * user has approved the plan (the user's decision of 2026-12-20). The runner allows every other call
 * of a harness tool itself. A call that gets a plan delta card anyway must not show a second one: app
 * then answers the first request itself (DESIGN.md "Harness tools").
 */
export const PLAN_MODE_CARDS: readonly HarnessToolName[] = ['spawn_worker', 'message_worker'];
