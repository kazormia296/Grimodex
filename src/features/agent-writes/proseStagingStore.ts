import { create } from "zustand";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type {
  ReproposalPriorityHold,
  ReproposalReceipt,
  ReproposalReceiver,
  ReproposalReleaseReason,
  StagingPane,
} from "./reproposalPriority";
import type { ProseStagingMode } from "./prose";

// React の次の描画を待たず、取得時に受取ペインを結び付ける。
export const stagingPanes = new Set<StagingPane>();

export interface PendingProseProposal {
  /** 再提示の引渡し先。優先を解いた後も表示の直前まで照合する。 */
  receipt?: ReproposalReceipt;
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
   * stale 検知に使う。DB 由来の提案では必ず入る。in-app agent の直接 enqueue
   * (toolExecutors → diff UI 専用) では省略され、その場合は比較しない。
   */
  baseVersion?: number;
  /** DB 由来の出所。直接 enqueue では両方とも省略される。 */
  sourceSurface?: string;
  sourceSessionId?: string | null;
}

interface ProseStagingState {
  pending: PendingProseProposal | null;
  reproposalHold: ReproposalPriorityHold | null;
  receiver?: ReproposalReceiver;
  readonly lastReleaseReason: ReproposalReleaseReason | null;
  resurfaceNonce: number;
  resurfaceSceneId: string | null;
  requestResurface: (sceneId: string) => void;
  enqueue: (proposal: PendingProseProposal) => void;
  clear: () => void;
}

export const useProseStagingStore = create<ProseStagingState>((set) => ({
  pending: null,
  reproposalHold: null,
  lastReleaseReason: null,
  resurfaceNonce: 0,
  resurfaceSceneId: null,
  requestResurface(sceneId) {
    set((s) => ({
      resurfaceSceneId: sceneId,
      resurfaceNonce: s.resurfaceNonce + 1,
    }));
  },
  enqueue(proposal) {
    set({ pending: proposal });
  },
  clear() {
    set({ pending: null });
  },
}));

export type ProseOwner = Readonly<
  WorkspaceIdentity & { projectId: string; publication: number }
>;
export function proseOwnerKey({
  path,
  openRevision,
  projectId,
  publication,
}: ProseOwner) {
  return JSON.stringify([path, openRevision, projectId, publication]);
}

export type ProseWait = Readonly<{
  owner: ProseOwner;
  sceneId: string;
  stagingId: string;
  display: number;
  attempt: number;
  checked: boolean;
}>;

// Kept separate from the legacy pending slot. Map replacement preserves arrival order.
export function createProseWaits(currentKey: () => string | null) {
  const rows = new Map<string, ProseWait>();
  let attempt = 0;
  function keyFor(owner: ProseOwner, sceneId: string, stagingId: string) {
    const key = proseOwnerKey(owner);
    if (key === currentKey()) return JSON.stringify([key, sceneId, stagingId]);
  }
  function owned(wait: ProseWait) {
    const key = keyFor(wait.owner, wait.sceneId, wait.stagingId);
    if (!key) return;
    const row = rows.get(key);
    if (row?.display === wait.display && row.attempt === wait.attempt) {
      return { key, row };
    }
  }
  return {
    admit(owner: ProseOwner, sceneId: string, stagingId: string) {
      const key = keyFor(owner, sceneId, stagingId);
      if (!key) return;
      const existing = rows.get(key);
      if (existing) return existing;
      const row: ProseWait = {
        owner: { ...owner },
        sceneId,
        stagingId,
        display: 1,
        attempt: ++attempt,
        checked: false,
      };
      rows.set(key, row);
      return row;
    },
    update(
      wait: ProseWait,
      change: "checked" | "newAttempt" | "newDisplay",
    ): ProseWait | undefined {
      const match = owned(wait);
      if (!match) return;
      const next = { ...match.row };
      if (change === "newAttempt") next.attempt = ++attempt;
      if (change === "newDisplay") next.display++;
      if (change === "checked") next.checked = true;
      rows.set(match.key, next);
      return next;
    },
    release(wait: ProseWait) {
      const match = owned(wait);
      return !!match && rows.delete(match.key);
    },
    select(eligible: (row: ProseWait) => boolean) {
      const key = currentKey();
      for (const row of rows.values()) {
        if (proseOwnerKey(row.owner) === key && eligible(row)) return row;
      }
    },
    discardStale() {
      const key = currentKey();
      if (key === null) return;
      for (const [id, row] of rows) {
        if (proseOwnerKey(row.owner) !== key) rows.delete(id);
      }
    },
  };
}
