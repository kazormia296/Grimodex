import { create } from "zustand";
import { scope } from "@/features/editor/beat/gridBeatMutationQueue";
import type { ProseStagingMode } from "./prose";

export interface PendingProseProposal {
  stagingId: string;
  sceneId: string;
  text: string;
  mode: ProseStagingMode;
  replaceFrom?: number;
  replaceTo?: number;
  /**
   * Headless content-addressable anchor for `insert` mode: a unique substring
   * of an existing block. The headless applier inserts the new prose
   * before/after the block containing it (external agents have no live cursor,
   * so position is specified by content, not a ProseMirror offset).
   */
  anchorText?: string;
  anchorPosition?: "before" | "after";
  /**
   * propose 時点の tree_nodes.version (prose_staging.base_version)。headless
   * 自動適用 (autoApplyProse) が「propose 後に本文が書き換わっていないか」の
   * stale 検知に使う。DB 由来の proposal (loadLatestProposedProse /
   * loadAllProposedProse) では必ず入る。in-app agent の直接 enqueue
   * (toolExecutors → diff UI 専用) では省略され、その場合は比較しない。
   */
  baseVersion?: number;
}

interface ProseStagingState {
  pending: PendingProseProposal | null;
  pendingScope: string;
  parked: Map<string, PendingProseProposal>;
  park: () => void;
  resurfaceNonce: number;
  resurfaceSceneId: string | null;
  requestResurface: (sceneId: string) => void;
  enqueue: (proposal: PendingProseProposal) => void;
  clear: () => void;
}

// 自動反映対象の直接追記は、場面を開き直しても通常の読込では出てこない。
const parkedProse = new Map<string, PendingProseProposal>();
function keep({ pending, pendingScope }: ProseStagingState) {
  if (!pending || pendingScope !== scope(pending.sceneId)) return;
  if (pending.mode !== "replace") parkedProse.set(pendingScope, pending);
}

export const useProseStagingStore = create<ProseStagingState>((set, get) => ({
  pending: null,
  pendingScope: "",
  parked: parkedProse,
  park() {
    keep(get());
    get().clear();
  },
  resurfaceNonce: 0,
  resurfaceSceneId: null,
  requestResurface(sceneId) {
    set((s) => ({
      resurfaceSceneId: sceneId,
      resurfaceNonce: s.resurfaceNonce + 1,
    }));
  },
  enqueue(proposal) {
    const pendingScope = scope(proposal.sceneId);
    if (get().pendingScope !== pendingScope) keep(get());
    if (parkedProse.get(pendingScope)?.stagingId === proposal.stagingId)
      parkedProse.delete(pendingScope);
    set({ pending: proposal, pendingScope });
  },
  clear() {
    set({ pending: null });
  },
}));
