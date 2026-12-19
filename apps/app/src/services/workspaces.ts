import { asc, eq } from 'drizzle-orm';
import { RPC_ERROR, RpcError, WorkspaceName } from '@harness/shared';
import type { CreateWorkspaceResponse, WorkspaceDto, WorkspaceScanResult } from '@harness/shared';
import type { Db } from '../db/client.ts';
import { workspaces } from '../db/schema.ts';
import { HttpError } from '../http-error.ts';
import { newId } from '../ids.ts';
import type { RunnerHub } from './runner-hub.ts';

type Row = typeof workspaces.$inferSelect;

const toDto = (row: Row): WorkspaceDto => ({
  id: row.id,
  name: row.name,
  summary: row.summary,
  updatedAt: row.updatedAt,
});

/** The runner owns the folders (only it mounts workspaces/); app owns the rows. */
export class WorkspacesService {
  readonly #db: Db;
  readonly #runner: Pick<RunnerHub, 'request'>;

  constructor(db: Db, runner: Pick<RunnerHub, 'request'>) {
    this.#db = db;
    this.#runner = runner;
  }

  list(): WorkspaceDto[] {
    return this.#db.select().from(workspaces).orderBy(asc(workspaces.name)).all().map(toDto);
  }

  async create(name: string): Promise<CreateWorkspaceResponse> {
    const parsedName = WorkspaceName.safeParse(name);
    if (!parsedName.success) throw new HttpError(400, 'invalid_workspace_name', parsedName.error.issues[0]?.message ?? 'Invalid name');

    const result = await this.#runner
      .request('workspace.create', { name: parsedName.data }, { timeoutMs: 60_000 })
      .catch(throwRunnerError);

    const now = Date.now();
    const existing = this.#db.select().from(workspaces).where(eq(workspaces.name, result.name)).get();
    const row = existing
      ? this.#db.update(workspaces).set({ updatedAt: now }).where(eq(workspaces.id, existing.id)).returning().get()
      : this.#db.insert(workspaces).values({ id: newId(), name: result.name, updatedAt: now }).returning().get();
    return { workspace: toDto(row), created: result.created, gitInitialized: result.gitInitialized };
  }

  /** The files and CLAUDE.md of a workspace, read by the runner. Keeps the hash of the file list. */
  async scan(name: string): Promise<WorkspaceScanResult> {
    const row = this.#db.select().from(workspaces).where(eq(workspaces.name, name)).get();
    if (!row) throw new HttpError(404, 'workspace_not_found', 'No such workspace.');
    const result = await this.#runner.request('workspace.scan', { name }, { timeoutMs: 60_000 }).catch((error: unknown) => {
      // The name is valid, so the runner can only object to the folder.
      if (error instanceof RpcError && error.code === RPC_ERROR.INVALID_PARAMS) {
        throw new HttpError(404, 'workspace_folder_missing', `workspaces/${name} is missing or is not a folder.`);
      }
      return throwRunnerError(error);
    });
    if (result.treeHash !== row.treeHash) {
      this.#db.update(workspaces).set({ treeHash: result.treeHash, updatedAt: Date.now() }).where(eq(workspaces.id, row.id)).run();
    }
    return result;
  }
}

function throwRunnerError(error: unknown): never {
  throw runnerError(error);
}

export function runnerError(error: unknown): HttpError {
  if (error instanceof RpcError && error.code === RPC_ERROR.NOT_CONNECTED) return new HttpError(503, 'runner_offline', 'The runner is not connected.');
  return new HttpError(502, 'runner_failed', error instanceof Error ? error.message : String(error));
}
