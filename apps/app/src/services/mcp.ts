import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { McpServerConfig } from '@harness/shared';
import { HttpError } from '../http-error.ts';

/**
 * Tools are named mcp__<server>__<tool> and every session allows mcp__harness__*, so neither
 * "harness" nor a name with "__" (harness__x) may come from this file.
 */
const ServerName = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'letters, digits, "-" and "_" only')
  .refine((name) => name !== 'harness' && !name.includes('__'), '"harness" and names with "__" are reserved');

/** config/mcp.json, in the format Claude Code uses for .mcp.json. */
const McpFile = z.strictObject({ mcpServers: z.record(ServerName, McpServerConfig) });

export type McpServers = Record<string, McpServerConfig>;

/**
 * config/mcp.json. Its definitions can hold tokens: they are read when a session starts, never
 * stored, and never quoted in an error.
 */
export class McpService {
  readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  /** Every server; none when there is no file. Throws when the file is not valid. */
  load(): McpServers {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT') return {};
      throw new Error(`config/mcp.json cannot be read (${code}).`, { cause: error });
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // JSON.parse quotes the text around the mistake, which may be a token.
      throw new Error('config/mcp.json is not valid JSON.');
    }
    const parsed = McpFile.safeParse(json);
    if (!parsed.success) {
      const first = parsed.error.issues[0]!;
      throw new Error(`config/mcp.json is not valid: ${first.path.join('.') || 'file'}: ${first.message}.`);
    }
    return parsed.data.mcpServers;
  }

  /** The definitions of the servers a session uses. */
  pick(names: readonly string[]): McpServers {
    if (names.length === 0) return {};
    let servers: McpServers;
    try {
      servers = this.load();
    } catch (error) {
      throw new HttpError(400, 'mcp_config_invalid', error instanceof Error ? error.message : String(error));
    }
    const missing = names.filter((name) => !Object.hasOwn(servers, name));
    if (missing.length > 0) throw new HttpError(400, 'mcp_server_missing', `Not in config/mcp.json: ${missing.join(', ')}.`);
    return Object.fromEntries(names.map((name) => [name, servers[name]!]));
  }
}
