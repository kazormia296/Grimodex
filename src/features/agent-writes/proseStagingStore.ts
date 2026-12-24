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

interface SceneGate {
  hidden: ReadonlySet<string>;
  waiting: string | null;
  paused: boolean;
  streak: number;
}

interface ProseStagingState {
  pending: PendingProseProposal | null;
  queue: Record<string, readonly PendingProseProposal[]>;
  queueVersion: number;
  gate: Record<string, SceneGate>;
  enqueueArrival: (proposal: PendingProseProposal) => void;
  returnToHead: (proposal: PendingProseProposal, keepReceipt?: boolean) => void;
  peekHead: (sceneId: string) => PendingProseProposal | undefined;
  commitHead: (sceneId: string, row: PendingProseProposal) => void;
  removeHead: (sceneId: string) => void;
  discardHead: (proposal: PendingProseProposal) => void;
  hideInScene: (sceneId: string, stagingId: string) => void;
  markWaiting: (proposal: PendingProseProposal) => void;
  failStreak: (sceneId: string) => void;
  resetStreak: (proposal: PendingProseProposal) => void;
  resetScene: (sceneId: string) => void;
  resetForProject: () => void;
  reproposalHold: ReproposalPriorityHold | null;
  receiver?: ReproposalReceiver;
  readonly lastReleaseReason: ReproposalReleaseReason | null;
  resurfaceNonce: number;
  resurfaceSceneId: string | null;
  requestResurface: (sceneId: string) => void;
  enqueue: (proposal: PendingProseProposal) => void;
  clear: () => void;
}

function withQueue(
  s: ProseStagingState,
  sceneId: string,
  rows: readonly PendingProseProposal[],
) {
  const queue = { ...s.queue };
  if (rows.length) queue[sceneId] = rows;
  else delete queue[sceneId];
  return { queue, queueVersion: s.queueVersion + 1 };
}

function withGate(
  s: ProseStagingState,
  sceneId: string,
  change: Partial<SceneGate>,
) {
  const current = s.gate[sceneId] ?? {
    hidden: new Set<string>(),
    waiting: null,
    paused: false,
    streak: 0,
  };
  return {
    gate: { ...s.gate, [sceneId]: { ...current, ...change } },
    queueVersion: s.queueVersion + 1,
  };
}

function withoutReceipt(proposal: PendingProseProposal) {
  if (!proposal.receipt) return proposal;
  const row = { ...proposal };
  delete row.receipt;
  return row;
}

export const useProseStagingStore = create<ProseStagingState>(
  (set, get, api) => ({
    pending: null,
    queue: {},
    queueVersion: 0,
    gate: {},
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
    enqueueArrival(proposal) {
      const { sceneId, stagingId } = proposal;
      const s = get();
      const rows = s.queue[sceneId] ?? [];
      if (
        s.pending?.stagingId === stagingId ||
        rows.some((p) => p.stagingId === stagingId)
      )
        return;
      set(withQueue(s, sceneId, [...rows, withoutReceipt(proposal)]));
    },
    returnToHead(proposal, keepReceipt = false) {
      const { sceneId, stagingId } = proposal;
      const s = get();
      const rows = s.queue[sceneId] ?? [];
      const pending = s.pending?.stagingId === stagingId ? null : s.pending;
      if (rows.some((p) => p.stagingId === stagingId)) {
        if (pending !== s.pending) set({ pending });
        return;
      }
      const head = keepReceipt ? proposal : withoutReceipt(proposal);
      set({ ...withQueue(s, sceneId, [head, ...rows]), pending });
    },
    enqueue(proposal) {
      const { sceneId, stagingId } = proposal;
      const { pending } = get();
      if (pending && pending.stagingId !== stagingId)
        get().returnToHead(pending);
      const s = get();
      const rows = s.queue[sceneId];
      set({
        ...(rows?.some((p) => p.stagingId === stagingId) &&
          withQueue(
            s,
            sceneId,
            rows.filter((p) => p.stagingId !== stagingId),
          )),
        pending: proposal,
      });
    },
    peekHead: (sceneId) => get().queue[sceneId]?.[0],
    commitHead(sceneId, row) {
      const s = get();
      const head = s.peekHead(sceneId);
      // 読み直した行は状態の照合だけに使い、表示には列の提案を渡す。
      if (row.sceneId === sceneId && head?.stagingId === row.stagingId)
        s.enqueue(head);
    },
    removeHead(sceneId) {
      const s = get();
      if (s.peekHead(sceneId))
        set(withQueue(s, sceneId, s.queue[sceneId].slice(1)));
    },
    discardHead(proposal) {
      const { sceneId, stagingId } = proposal;
      const s = get();
      s.hideInScene(sceneId, stagingId);
      if (s.pending === proposal) s.clear();
      else if (s.peekHead(sceneId) === proposal) s.removeHead(sceneId);
    },
    hideInScene(sceneId, stagingId) {
      const s = get();
      const gate = s.gate[sceneId];
      if (gate?.hidden.has(stagingId)) return;
      set(
        withGate(s, sceneId, {
          hidden: new Set(gate?.hidden).add(stagingId),
          ...(gate?.waiting === stagingId && { waiting: null }),
        }),
      );
    },
    markWaiting({ sceneId, stagingId }) {
      set(withGate(get(), sceneId, { waiting: stagingId }));
    },
    failStreak(sceneId) {
      const s = get();
      const streak = (s.gate[sceneId]?.streak ?? 0) + 1;
      set(withGate(s, sceneId, { streak, paused: streak >= 2 }));
    },
    resetStreak({ sceneId, stagingId }) {
      const s = get();
      set(
        withGate(s, sceneId, {
          streak: 0,
          ...(s.gate[sceneId]?.waiting === stagingId && { waiting: null }),
        }),
      );
    },
    resetScene(sceneId) {
      const s = get();
      const gate = { ...s.gate };
      delete gate[sceneId];
      const rows = s.queue[sceneId];
      if (rows?.some((p) => p.receipt))
        set({ gate, ...withQueue(s, sceneId, rows.map(withoutReceipt)) });
      else set({ gate, queueVersion: s.queueVersion + 1 });
    },
    resetForProject() {
      get().reproposalHold?.release("workspace-reset");
      set(
        { ...api.getInitialState(), queueVersion: get().queueVersion + 1 },
        true,
      );
    },
    clear() {
      set({ pending: null });
    },
  }),
);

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
