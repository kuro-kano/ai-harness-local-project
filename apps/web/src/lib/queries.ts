import { QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  CreateWorkspaceResponse,
  HealthResponse,
  MeResponse,
  OllamaModelsResponse,
  SettingsResponse,
  TaskDetail,
  TaskListItem,
  UsageSummary,
  WorkspaceDto,
} from '@harness/shared';
import type { SettingsPatch } from '@harness/shared';
import { ApiRequestError, api } from './api.ts';

export const queryKeys = {
  me: ['me'] as const,
  tasks: ['tasks'] as const,
  task: (id: string) => ['task', id] as const,
  health: ['health'] as const,
  usage: ['usage'] as const,
  settings: ['settings'] as const,
  workspaces: ['workspaces'] as const,
  ollamaModels: ['ollama-models'] as const,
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

export const useOllamaModels = (enabled = true) =>
  useQuery({
    queryKey: queryKeys.ollamaModels,
    queryFn: () => api('/ollama/models', { schema: OllamaModelsResponse }).then((r) => r.models),
    enabled,
    retry: false,
  });
