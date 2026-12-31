import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { z } from 'zod';
import {
  AgentDetail,
  AgentsResponse,
  ApprovePlanResponse,
  CreateTaskResponse,
  CreateWorkspaceResponse,
  HealthResponse,
  MeResponse,
  ModelsResponse,
  OllamaModelsResponse,
  RestoreResponse,
  SettingsResponse,
  SnapshotChangesResponse,
  SnapshotsResponse,
  TaskDetail,
  TaskListItem,
  UsageSummary,
  ValidateAgentResponse,
  WorkspaceDto,
  WorkspaceScanResponse,
} from '@harness/shared';
import type { ApprovalDecision, CreateTaskRequest, PlanAnswers, PlannerPicksRequest, SettingsPatch } from '@harness/shared';
import { ApiRequestError, api } from './api.ts';
import { modelLabelFrom } from './format.ts';
import type { ModelLabel } from './format.ts';
import type { PlanEdits } from './plan-edits.ts';

export const queryKeys = {
  me: ['me'] as const,
  tasks: ['tasks'] as const,
  task: (id: string) => ['task', id] as const,
  allTasks: ['task'] as const,
  health: ['health'] as const,
  usage: ['usage'] as const,
  settings: ['settings'] as const,
  workspaces: ['workspaces'] as const,
  workspaceScan: (name: string) => ['workspace-scan', name] as const,
  allSnapshots: ['snapshots'] as const,
  snapshots: (workspace: string) => ['snapshots', workspace] as const,
  snapshotChanges: (workspace: string, id: string) => ['snapshots', workspace, id] as const,
  agents: ['agents'] as const,
  agent: (name: string) => ['agent', name] as const,
  ollamaModels: ['ollama-models'] as const,
  models: ['models'] as const,
};

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        refetchOnWindowFocus: true,
        retry: (count, error) => !(error instanceof ApiRequestError && error.status > 0 && error.status < 500) && count < 2,
      },
    },
  });
}

export const useMe = () =>
  useQuery({ queryKey: queryKeys.me, queryFn: () => api('/auth/me', { schema: MeResponse }), retry: false, staleTime: 60_000 });

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (password: string) => api('/auth/login', { method: 'POST', body: { password }, schema: MeResponse }),
    onSuccess: (me) => {
      qc.setQueryData(queryKeys.me, me);
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST' }),
    onSettled: () => {
      qc.clear();
    },
  });
}

export const useTasks = () =>
  useQuery({
    queryKey: queryKeys.tasks,
    queryFn: () => api('/tasks', { schema: z.object({ tasks: z.array(TaskListItem) }) }).then((r) => r.tasks),
  });

export const useTask = (id: string) =>
  useQuery({ queryKey: queryKeys.task(id), queryFn: () => api(`/tasks/${encodeURIComponent(id)}`, { schema: TaskDetail }) });

export function useCreateTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (request: CreateTaskRequest) => api('/tasks', { method: 'POST', body: request, schema: CreateTaskResponse }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.tasks }),
  });
}

/** Reads the tasks again after an action, also a failed one: the screen was probably out of date. */
function useTaskMutation<V, D = unknown>(mutationFn: (variables: V) => Promise<D>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: queryKeys.tasks }), qc.invalidateQueries({ queryKey: queryKeys.allTasks })]),
  });
}

const post = (path: string, body?: unknown) => api(path, { method: 'POST', body });

/** `stop` also stops a draft; `cancel` and `planner/retry` only while the task is planning. */
export const useTaskAction = (taskId: string) =>
  useTaskMutation((action: 'stop' | 'done' | 'cancel' | 'planner/retry') => post(`/tasks/${encodeURIComponent(taskId)}/${action}`));

/**
 * Revise of the proposed plan (DESIGN.md "Plan card"). App reads the card's edits from what it
 * stored, so the save that waits goes first. The answers picked in the card go along and are
 * cleared once app has them.
 */
async function revisePlan(edits: PlanEdits, feedback?: string): Promise<unknown> {
  await edits.flush();
  const answers: PlanAnswers | undefined = edits.answersToSend();
  const body = { ...(feedback === undefined ? {} : { feedback }), ...(answers ? { answers } : {}) };
  const answer = await post(`/plans/${encodeURIComponent(edits.planId)}/revise`, body);
  edits.clearAnswers();
  return answer;
}

/**
 * A message to the Planner: a revision of the proposed plan, or without one (a first draft that
 * stopped or failed) a message to the Planner itself. Both answer 202; the new plan comes as `plan.updated`.
 */
export const usePlannerMessage = (taskId: string, edits: PlanEdits | null) =>
  useTaskMutation((feedback: string) =>
    edits === null ? post(`/tasks/${encodeURIComponent(taskId)}/planner/revise`, { feedback }) : revisePlan(edits, feedback),
  );

/** "ส่งคำตอบให้ Planner": a revision with the answers picked in the card. */
export const useAnswerPlanner = (edits: PlanEdits) => useTaskMutation(() => revisePlan(edits));

/** Confirm approves the stored edits, so the save that waits goes first. */
export const useApprovePlan = (edits: PlanEdits) =>
  useTaskMutation(async () => {
    await edits.flush();
    return api(`/plans/${encodeURIComponent(edits.planId)}/approve`, { method: 'POST', body: {}, schema: ApprovePlanResponse });
  });

export const useSessionAction = (sessionId: string) =>
  useTaskMutation((action: 'interrupt' | 'resume') => post(`/sessions/${encodeURIComponent(sessionId)}/${action}`));

/** Turns auto-accept of one session on or off. Pending until the task has been read again, so the switch does not jump back. */
export const useAutoAccept = (sessionId: string) =>
  useTaskMutation((enabled: boolean) => api(`/sessions/${encodeURIComponent(sessionId)}/auto-accept`, { method: 'PUT', body: { enabled } }));

export const useSendMessage = (sessionId: string) =>
  useTaskMutation((text: string) => post(`/sessions/${encodeURIComponent(sessionId)}/messages`, { text }));

export const useDecide = (approvalId: string) =>
  useTaskMutation((decision: ApprovalDecision) => post(`/approvals/${encodeURIComponent(approvalId)}`, decision));

export const useHealth = () =>
  useQuery({
    queryKey: queryKeys.health,
    queryFn: () => api('/health', { schema: HealthResponse }),
    refetchInterval: 30_000,
  });

export function useRefreshHealth() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api('/health?refresh=1', { schema: HealthResponse }),
    onSuccess: (health) => qc.setQueryData(queryKeys.health, health),
  });
}

export const useUsage = () =>
  useQuery({ queryKey: queryKeys.usage, queryFn: () => api('/usage', { schema: UsageSummary }), refetchInterval: 60_000 });

/** Costs one small request on the plan, so only a click starts it. */
export function useRefreshLimits() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api('/usage/refresh', { method: 'POST', schema: UsageSummary }),
    onSuccess: (usage) => qc.setQueryData(queryKeys.usage, usage),
    // The request also shows whether Claude takes the token.
    onSettled: () => qc.invalidateQueries({ queryKey: queryKeys.health }),
  });
}

export const useSettings = () =>
  useQuery({ queryKey: queryKeys.settings, queryFn: () => api('/settings', { schema: SettingsResponse }) });

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatch) => api('/settings', { method: 'PUT', body: patch, schema: SettingsResponse }),
    onSuccess: (settings) => {
      qc.setQueryData(queryKeys.settings, settings);
      void qc.invalidateQueries({ queryKey: queryKeys.health });
      void qc.invalidateQueries({ queryKey: queryKeys.usage });
    },
  });
}

export const useWorkspaces = () =>
  useQuery({
    queryKey: queryKeys.workspaces,
    queryFn: () => api('/workspaces', { schema: z.object({ workspaces: z.array(WorkspaceDto) }) }).then((r) => r.workspaces),
  });

export function useCreateWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api('/workspaces', { method: 'POST', body: { name }, schema: CreateWorkspaceResponse }),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.workspaces }),
  });
}

export const useWorkspaceScan = (name: string) =>
  useQuery({
    queryKey: queryKeys.workspaceScan(name),
    queryFn: () => api(`/workspaces/${encodeURIComponent(name)}/scan`, { schema: WorkspaceScanResponse }),
    retry: false,
  });

const snapshotsPath = (workspace: string) => `/workspaces/${encodeURIComponent(workspace)}/snapshots`;

/** The files can change at any time, so both are read again whenever the undo screen opens. */
export const useSnapshots = (workspace: string) =>
  useQuery({ queryKey: queryKeys.snapshots(workspace), queryFn: () => api(snapshotsPath(workspace), { schema: SnapshotsResponse }), staleTime: 0, retry: false });

export const useSnapshotChanges = (workspace: string, id: string) =>
  useQuery({
    queryKey: queryKeys.snapshotChanges(workspace, id),
    queryFn: () => api(`${snapshotsPath(workspace)}/${id}`, { schema: SnapshotChangesResponse }),
    staleTime: 0,
    retry: false,
  });

/** Pending until the changes have been read again, so nothing can be picked from the old list. */
export function useRestore(workspace: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (paths: string[]) => api(`${snapshotsPath(workspace)}/${id}/restore`, { method: 'POST', body: { paths }, schema: RestoreResponse }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: queryKeys.snapshots(workspace) }), qc.invalidateQueries({ queryKey: queryKeys.workspaceScan(workspace) })]),
  });
}

export const useAgents = () =>
  useQuery({ queryKey: queryKeys.agents, queryFn: () => api('/agents', { schema: AgentsResponse }).then((r) => r.agents) });

export const useAgent = (name: string) =>
  useQuery({ queryKey: queryKeys.agent(name), queryFn: () => api(`/agents/${encodeURIComponent(name)}`, { schema: AgentDetail }) });

export const validateAgent = (name: string, content: string, signal: AbortSignal) =>
  api('/agents/validate', { method: 'POST', body: { name, content }, schema: ValidateAgentResponse, signal });

export function useSaveAgent(name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (content: string) => api(`/agents/${encodeURIComponent(name)}`, { method: 'PUT', body: { content }, schema: AgentDetail }),
    onSuccess: (agent) => {
      qc.setQueryData(queryKeys.agent(name), agent);
      void qc.invalidateQueries({ queryKey: queryKeys.agents });
    },
  });
}

export const useOllamaModels = (enabled = true) =>
  useQuery({
    queryKey: queryKeys.ollamaModels,
    queryFn: () => api('/ollama/models', { schema: OllamaModelsResponse }).then((r) => r.models),
    enabled,
    retry: false,
  });

export const useModels = () => useQuery({ queryKey: queryKeys.models, queryFn: () => api('/models', { schema: ModelsResponse }), staleTime: 60_000 });

/** A change of the list answers with the whole list. */
function useModelsMutation<V>(mutationFn: (variables: V) => Promise<ModelsResponse>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn, onSuccess: (models) => qc.setQueryData(queryKeys.models, models) });
}

export const useRefreshModels = () => useModelsMutation((_: void) => api('/models/refresh', { method: 'POST', schema: ModelsResponse }));
export const useAddModel = () => useModelsMutation((id: string) => api('/models', { method: 'POST', body: { id }, schema: ModelsResponse }));
export const useRemoveModel = () => useModelsMutation((id: string) => api(`/models/${encodeURIComponent(id)}`, { method: 'DELETE', schema: ModelsResponse }));
export const usePlannerPicks = () => useModelsMutation((body: PlannerPicksRequest) => api('/models/planner', { method: 'PUT', body, schema: ModelsResponse }));

/** The name of a model on the page. Its ID until the list is here. */
export function useModelLabel(): ModelLabel {
  const labels = useModels().data?.labels;
  return useMemo(() => modelLabelFrom(labels), [labels]);
}
