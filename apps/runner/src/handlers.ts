import type { RunnerConfig } from './config.ts';
import type { RunnerPeer } from './connection.ts';
import { claudeAuthStatus } from './claude-cli.ts';
import type { ExecFn } from './claude-cli.ts';
import type { checkLimits } from './limits.ts';
import type { checkModel, listModels } from './models.ts';
import type { SessionService } from './sessions.ts';
import type { SnapshotService } from './snapshots.ts';
import { readToolResult } from './tool-results.ts';
import { createWorkspace, scanWorkspace } from './workspace.ts';

export type HandlerDeps = {
  config: Pick<RunnerConfig, 'workspacesDir' | 'claudeConfigDir' | 'oauthToken'>;
  exec: ExecFn;
  /** Resolved lazily so a missing binary fails the health check, not the runner. */
  claudeExecutable: () => string;
  env: NodeJS.ProcessEnv;
  checkLimits: (request: Parameters<typeof checkLimits>[1]) => ReturnType<typeof checkLimits>;
  listModels: () => ReturnType<typeof listModels>;
  checkModel: (request: Parameters<typeof checkModel>[1]) => ReturnType<typeof checkModel>;
  sessions: Pick<SessionService, 'start' | 'send' | 'interrupt' | 'close' | 'setPermissionMode' | 'setModel'>;
  snapshots: Pick<SnapshotService, 'take' | 'list' | 'compare' | 'restore'>;
};

const OK = { ok: true } as const;

/** Requests the runner serves (DESIGN.md "runner ↔ app"). */
export function registerHandlers(peer: RunnerPeer, deps: HandlerDeps): void {
  peer.handle('auth.status', () =>
    claudeAuthStatus({ exec: deps.exec, executable: deps.claudeExecutable(), env: deps.env, oauthToken: deps.config.oauthToken }),
  );
  peer.handle('limits.check', (request) => deps.checkLimits(request));
  peer.handle('models.list', async () => ({ models: await deps.listModels() }));
  peer.handle('models.check', (request) => deps.checkModel(request));
  peer.handle('workspace.create', ({ name }) =>
    createWorkspace(deps.config.workspacesDir, name, { exec: deps.exec, env: deps.env }),
  );
  peer.handle('workspace.scan', ({ name }) => scanWorkspace(deps.config.workspacesDir, name, { exec: deps.exec, env: deps.env }));
  peer.handle('snapshot.take', ({ workspace, sessionId }) => deps.snapshots.take(workspace, sessionId));
  peer.handle('snapshot.list', async ({ workspace }) => ({ snapshots: await deps.snapshots.list(workspace) }));
  peer.handle('snapshot.compare', ({ workspace, id }) => deps.snapshots.compare(workspace, id));
  peer.handle('snapshot.restore', ({ workspace, id, paths }) => deps.snapshots.restore(workspace, id, paths));
  peer.handle('session.start', async ({ config }) => {
    await deps.sessions.start(config);
    return OK;
  });
  peer.handle('session.send', ({ id, message, synthetic, ids }) => ({ ...OK, ...deps.sessions.send(id, message, synthetic, ids) }));
  peer.handle('session.interrupt', async ({ id }) => {
    await deps.sessions.interrupt(id);
    return OK;
  });
  peer.handle('session.close', async ({ id }) => {
    await deps.sessions.close(id);
    return OK;
  });
  peer.handle('session.readToolResult', ({ id, path }) => readToolResult(deps.config.claudeConfigDir, id, path));
  peer.handle('session.setPermissionMode', async ({ id, mode }) => ({ mode: await deps.sessions.setPermissionMode(id, mode) }));
  peer.handle('session.setModel', async ({ id, model }) => {
    await deps.sessions.setModel(id, model);
    return OK;
  });
}
