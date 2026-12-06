import { create } from 'zustand';

type UiState = {
  /** The details panel on the right of the Task view. */
  detailsOpen: boolean;
  toggleDetails: () => void;
  /** Session picked in the session line, per task. */
  selectedSession: Record<string, string>;
  selectSession: (taskId: string, sessionId: string) => void;
  /** WS /ws connection state, shown when the live feed is down. */
  liveConnected: boolean;
  setLiveConnected: (connected: boolean) => void;
};

export const useUi = create<UiState>((set) => ({
  detailsOpen: true,
  toggleDetails: () => set((s) => ({ detailsOpen: !s.detailsOpen })),
  selectedSession: {},
  selectSession: (taskId, sessionId) => set((s) => ({ selectedSession: { ...s.selectedSession, [taskId]: sessionId } })),
  liveConnected: false,
  setLiveConnected: (liveConnected) => set({ liveConnected }),
}));
