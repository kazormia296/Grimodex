import { create } from "zustand";
import { subscribeCurrentProjectChange } from "@/application/project/currentProjectAuthority";
import type { EncodedDocumentKey } from "@/features/editor/document/documentKey";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import type { GroupIndex } from "@/features/editor/tabStore";
import {
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { REPROPOSAL_PRIORITY_MS } from "./reproposalPriorityTiming";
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
   * stale 検知に使う。DB 由来の提案では必ず入る。in-app agent の直接 enqueue
   * (toolExecutors → diff UI 専用) では省略され、その場合は比較しない。
   */
  baseVersion?: number;
  /** DB 由来の出所。直接 enqueue では両方とも省略される。 */
  sourceSurface?: string;
  sourceSessionId?: string | null;
}

export interface ProseStagingScope {
  sceneId: string;
  documentKey: EncodedDocumentKey | null;
  projectionKey: string | null;
  groupIndex: GroupIndex | null;
}

export type ReproposalReleaseReason =
  | "shown"
  | "no-target"
  | "suppressed"
  | "save-failed"
  | "load-failed"
  | "show-failed"
  | "expired"
  | "left-scene"
  | "scope-changed"
  | "lease-released"
  | "superseded"
  | "normal-save"
  | "workspace-reset";

export interface ReproposalPriorityHold {
  readonly token: symbol;
  readonly scope: ProseStagingScope;
  readonly stagingId: string;
  readonly expiresAt: number;
}

export interface SupersededRequest {
  readonly stagingId: string;
  readonly epoch: number;
}

export type HandOffResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "stale-notice"
        | "scope-mismatch"
        | "duplicate"
        | "expired"
        | "no-hold";
    };

const handOffRelease = {
  "stale-notice": "scope-changed",
  "scope-mismatch": "scope-changed",
  duplicate: "shown",
  expired: "expired",
} as const satisfies Record<string, ReproposalReleaseReason>;

export function sameProseStagingScope(
  a: ProseStagingScope,
  b: ProseStagingScope,
) {
  return (
    a.sceneId === b.sceneId &&
    a.documentKey === b.documentKey &&
    a.projectionKey === b.projectionKey &&
    a.groupIndex === b.groupIndex
  );
}

interface ProseStagingState {
  pending: PendingProseProposal | null;
  reproposalHold: ReproposalPriorityHold | null;
  supersededRequest: SupersededRequest | null;
  acquireReproposalPriority(
    scope: ProseStagingScope,
    stagingId: string,
  ): ReproposalPriorityHold | null;
  isReproposalPriorityHeld(now?: number): boolean;
  releaseReproposalPriority(
    hold: ReproposalPriorityHold,
    reason: ReproposalReleaseReason,
  ): boolean;
  supersedeStagedProposal(hold: ReproposalPriorityHold): boolean;
  handOffReproposal(
    hold: ReproposalPriorityHold,
    proposal: PendingProseProposal,
    currentScope: ProseStagingScope,
    currentNonce: number,
  ): HandOffResult;
  resurfaceNonce: number;
  resurfaceSceneId: string | null;
  requestResurface: (sceneId: string) => void;
  enqueue: (proposal: PendingProseProposal) => void;
  clear: () => void;
}

let disposePriority: (() => void) | undefined;

export const useProseStagingStore = create<ProseStagingState>((set, get) => ({
  pending: null,
  reproposalHold: null,
  supersededRequest: null,
  acquireReproposalPriority(scope, stagingId) {
    const now = Date.now();
    if (get().isReproposalPriorityHeld(now)) return null;
    disposePriority?.();
    const hold = Object.freeze({
      token: Symbol(),
      scope: Object.freeze({ ...scope }),
      stagingId,
      expiresAt: now + REPROPOSAL_PRIORITY_MS,
    });
    const reset = () =>
      get().releaseReproposalPriority(hold, "workspace-reset");
    const revision = getWorkspaceBindingRevision();
    const unsubscribeWorkspace = subscribeCurrentWorkspaceIdentity(() => {
      if (revision !== getWorkspaceBindingRevision()) reset();
    });
    const unsubscribeProject = subscribeCurrentProjectChange(reset);
    const timer = setTimeout(
      () => get().releaseReproposalPriority(hold, "expired"),
      REPROPOSAL_PRIORITY_MS,
    );
    disposePriority = () => {
      clearTimeout(timer);
      unsubscribeWorkspace();
      unsubscribeProject();
    };
    set({ reproposalHold: hold });
    return hold;
  },
  isReproposalPriorityHeld(now = Date.now()) {
    const hold = get().reproposalHold;
    return hold !== null && now < hold.expiresAt;
  },
  releaseReproposalPriority(hold) {
    if (get().reproposalHold?.token !== hold.token) return false;
    disposePriority?.();
    disposePriority = undefined;
    set({ reproposalHold: null });
    return true;
  },
  supersedeStagedProposal(hold) {
    const { reproposalHold, pending, supersededRequest } = get();
    if (
      reproposalHold?.token !== hold.token ||
      (pending && pending.stagingId !== hold.stagingId)
    )
      return false;
    set({
      pending: null,
      supersededRequest: {
        stagingId: hold.stagingId,
        epoch: (supersededRequest?.epoch ?? 0) + 1,
      },
    });
    return true;
  },
  handOffReproposal(hold, proposal, currentScope, currentNonce) {
    const state = get();
    if (state.reproposalHold?.token !== hold.token)
      return { ok: false, reason: "no-hold" };
    const reject = (reason: keyof typeof handOffRelease): HandOffResult => {
      state.releaseReproposalPriority(hold, handOffRelease[reason]);
      return { ok: false, reason };
    };
    if (!state.isReproposalPriorityHeld()) return reject("expired");
    if (currentNonce !== state.resurfaceNonce) return reject("stale-notice");
    if (
      !sameProseStagingScope(hold.scope, currentScope) ||
      proposal.sceneId !== currentScope.sceneId ||
      proposal.stagingId !== hold.stagingId
    )
      return reject("scope-mismatch");
    if (
      state.pending?.stagingId === hold.stagingId ||
      useInlineAiStore.getState().stagingId === hold.stagingId
    )
      return reject("duplicate");
    state.enqueue(proposal);
    return { ok: true };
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
    const hold = get().reproposalHold;
    set({ pending: proposal });
    if (hold && hold.stagingId !== proposal.stagingId) {
      get().releaseReproposalPriority(hold, "superseded");
    }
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
