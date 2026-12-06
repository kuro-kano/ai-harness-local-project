import type { RunnerConfig } from './config.ts';
import type { RunnerPeer } from './connection.ts';
import { claudeAuthStatus } from './claude-cli.ts';
import type { ExecFn } from './claude-cli.ts';
import { createWorkspace } from './workspace.ts';

export type HandlerDeps = {
  config: Pick<RunnerConfig, 'workspacesDir'>;
  exec: ExecFn;
  /** Resolved lazily so a missing binary fails the health check, not the runner. */
  claudeExecutable: () => string;
  env: NodeJS.ProcessEnv;
};

/**
 * Requests the runner serves in Phase 0. The session.* methods are left unregistered,
 * so app gets "Method not available" until Phase 1.
 */
export function registerHandlers(peer: RunnerPeer, deps: HandlerDeps): void {
  peer.handle('auth.status', () =>
    claudeAuthStatus({ exec: deps.exec, executable: deps.claudeExecutable(), env: deps.env }),
  );
  peer.handle('workspace.create', ({ name }) =>
    createWorkspace(deps.config.workspacesDir, name, { exec: deps.exec, env: deps.env }),
  );
}
