import { create } from "zustand";
import type { MentionRole } from "@/features/codex/CodexMentionExtension";

export interface RoleSuggestionEntry {
  sceneId?: string;
  codexId: string;
  name: string;
  currentRole: MentionRole;
  suggestedRole: MentionRole;
  confidence: number;
  status: "pending" | "accepted" | "rejected";
}

interface RoleSuggestionsState {
  /** beatId → suggestions (confidence 降順で格納) */
  byBeatId: Record<string, RoleSuggestionEntry[]>;

  setSuggestions(beatId: string, list: RoleSuggestionEntry[]): void;
  markStatus(
    beatId: string,
    codexId: string,
    status: "accepted" | "rejected",
    sceneId?: string,
  ): void;
  clearBeat(beatId: string, sceneId?: string | null): void;
  /** Returns only pending suggestions for the given beat. */
  getActive(beatId: string): RoleSuggestionEntry[];
}

function replaceForScenes(
  state: RoleSuggestionsState,
  beatId: string,
  list: RoleSuggestionEntry[],
  scenes = new Set(list.map((e) => e.sceneId)),
) {
  const previous = state.byBeatId[beatId] ?? [];
  const kept = previous.filter(
    (e) => e.sceneId !== undefined && !scenes.has(e.sceneId),
  );
  if (!list.length && kept.length === previous.length) return state;
  const byBeatId = { ...state.byBeatId };
  const entries = kept.concat(list);
  if (entries.length)
    byBeatId[beatId] = entries.sort((a, b) => b.confidence - a.confidence);
  else delete byBeatId[beatId];
  return { byBeatId };
}

export const useRoleSuggestionsStore = create<RoleSuggestionsState>()(
  (set, get) => ({
    byBeatId: {},

    setSuggestions(beatId, list) {
      set((s) => replaceForScenes(s, beatId, list));
    },

    markStatus(beatId, codexId, status, sceneId) {
      set((s) => {
        const entries = s.byBeatId[beatId];
        if (!entries) return s;
        return {
          byBeatId: {
            ...s.byBeatId,
            [beatId]: entries.map((e) =>
              e.codexId === codexId && e.sceneId === sceneId
                ? { ...e, status }
                : e,
            ),
          },
        };
      });
    },

    clearBeat(beatId, sceneId) {
      set((s) =>
        replaceForScenes(s, beatId, [], new Set([sceneId ?? undefined])),
      );
    },

    getActive(beatId) {
      return (get().byBeatId[beatId] ?? []).filter(
        (e) => e.status === "pending",
      );
    },
  }),
);
