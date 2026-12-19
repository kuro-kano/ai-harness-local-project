import { randomUUID } from 'node:crypto';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { HARNESS_SERVER, HARNESS_TOOLS, HarnessToolName, PLAN_MODE_CARDS, harnessToolId } from '@harness/shared';
import type { HarnessCallParams, HarnessCallResult, SessionRole } from '@harness/shared';

/** Where Claude Code puts the id of the tool call in an MCP request. */
const TOOL_USE_ID = 'claudecode/toolUseId';

type Extra = { signal: AbortSignal; _meta?: Record<string, unknown> };
type CallApp = (call: Omit<HarnessCallParams, 'id'>, signal: AbortSignal) => Promise<HarnessCallResult>;

const PLAN_MODE_CARD_IDS = PLAN_MODE_CARDS.map(harnessToolId);

/**
 * The harness tools of one session (DESIGN.md "Harness tools"): an MCP server in this process that
 * passes every call to app, and what the runner says when Claude Code asks about such a call.
 */
export function harnessTools(role: SessionRole, callApp: CallApp) {
  let mode: string | undefined;
  return {
    server: createSdkMcpServer({
      name: HARNESS_SERVER,
      // In the first request, and not behind a tool search.
      alwaysLoad: true,
      tools: Object.entries(HARNESS_TOOLS[role]).map(([name, { description, input }]) =>
        tool(name, description, input.shape, async (args, extra) => {
          const { signal, _meta } = extra as Extra;
          const id = _meta?.[TOOL_USE_ID];
          const { content, isError } = await callApp(
            { toolUseId: typeof id === 'string' && id ? id : randomUUID(), tool: HarnessToolName.parse(name), args },
            signal,
          );
          return { content: [{ type: 'text', text: content }], ...(isError && { isError }) };
        }),
      ),
    }),

    /** A PreToolUse hook: it hears the mode of each call right before canUseTool is asked about it, and decides nothing. */
    noteMode: (async (input) => {
      if (input.hook_event_name === 'PreToolUse') mode = input.permission_mode;
      return {};
    }) satisfies HookCallback,

    /**
     * Claude Code asks about these tools although the rule `mcp__harness__*` allows them: in plan mode
     * (DESIGN.md "ความต่างของ SDK" row 36). Null for the tool of another server; one that only has the
     * name does not count. A mode that Claude Code does not tell is taken for plan mode.
     */
    verdict(toolName: string, mcpServer: Parameters<CanUseTool>[2]['mcpServer']): 'allow' | 'card' | null {
      if (mcpServer?.source !== 'sdk' || mcpServer.name !== HARNESS_SERVER) return null;
      return PLAN_MODE_CARD_IDS.includes(toolName) && (mode === undefined || mode === 'plan') ? 'card' : 'allow';
    },
  };
}
