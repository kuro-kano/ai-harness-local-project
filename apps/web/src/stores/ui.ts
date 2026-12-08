import { create } from 'zustand';

/** `base` is the saved text the draft started from, or null for a new agent. */
export type AgentDraft = { content: string; base: string | null };

type UiState = {
  /** The details panel on the right of the Task view. */
  detailsOpen: boolean;
  toggleDetails: () => void;
  /** Session picked in the session line, per task. */
  selectedSession: Record<string, string>;
  selectSession: (taskId: string, sessionId: string) => void;
  /** WS /ws connection state, shown when the live feed is down. Null before the first answer. */
  liveConnected: boolean | null;
  setLiveConnected: (connected: boolean) => void;
  /** AGENT.md texts that are not saved yet, by agent. They survive a visit to another page. */
  agentDrafts: Record<string, AgentDraft>;
  setAgentDraft: (name: string, draft: AgentDraft | null) => void;
};

export const useUi = create<UiState>((set) => ({
  detailsOpen: true,
  toggleDetails: () => set((s) => ({ detailsOpen: !s.detailsOpen })),
  selectedSession: {},
  selectSession: (taskId, sessionId) => set((s) => ({ selectedSession: { ...s.selectedSession, [taskId]: sessionId } })),
  liveConnected: null,
  setLiveConnected: (liveConnected) => set({ liveConnected }),
  agentDrafts: {},
  setAgentDraft: (name, draft) =>
    set(({ agentDrafts: { [name]: _old, ...others } }) => ({ agentDrafts: draft ? { ...others, [name]: draft } : others })),
}));
