import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { subscribeCurrentProjectChange } from "@/application/project/currentProjectAuthority";
import {
  documentKeyForEditor,
  encodeDocumentKey,
  type EncodedDocumentKey,
} from "@/features/editor/document/documentKey";
import {
  hasPendingCoordinatedDocumentMutation,
  isExclusiveDocumentLeaseActive,
  subscribeExclusiveDocumentLease,
} from "@/features/editor/document/documentSaveCoordinator";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { proseRevertWatch } from "@/features/editor/inlineAi/proseRevertWatch";
import type { InlineAiProjectionAuthority } from "@/features/editor/inlineAi/useInlineAiDiff";
import type { GroupIndex } from "@/features/editor/tabStore";
import { subscribeAutoSaveUnsavedState } from "@/hooks/useAutoSave";
import {
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  useProseStagingStore as store,
  type PendingProseProposal,
} from "./proseStagingStore";
import { REPROPOSAL_PRIORITY_MS } from "./reproposalPriorityTiming";

export interface ProseStagingScope {
  sceneId: string;
  documentKey: EncodedDocumentKey;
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

type HandOffResult =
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

export interface StagingPane {
  sceneId: string | null;
  projection?: InlineAiProjectionAuthority;
  groupIndex?: GroupIndex;
  isRecipient: boolean;
  awaiting?: ReproposalPriorityHold;
}

function currentScope(pane: StagingPane): ProseStagingScope | null {
  const { sceneId, projection, groupIndex } = pane;
  if (!sceneId || !pane.isRecipient) return null;
  const key = projection
    ? projection.documentKeyRef?.current
    : documentKeyForEditor("scene", sceneId);
  if (!key) return null;
  return {
    sceneId,
    documentKey: encodeDocumentKey(key),
    projectionKey: projection?.keyRef.current ?? null,
    groupIndex: groupIndex ?? null,
  };
}

function sameScope(a: ProseStagingScope, b: ProseStagingScope | null) {
  return (
    b !== null &&
    a.sceneId === b.sceneId &&
    a.documentKey === b.documentKey &&
    a.projectionKey === b.projectionKey &&
    a.groupIndex === b.groupIndex
  );
}

const state = store.getState;
export interface ReproposalPriorityHold {
  readonly token: symbol;
  readonly scope: ProseStagingScope;
  readonly stagingId: string;
  readonly expiresAt: number;
  bind(pane: StagingPane): void;
  leave(pane: StagingPane): void;
  skipDisplay(hasEditor: boolean): void;
  release(reason: ReproposalReleaseReason): void;
  supersede(): boolean;
  handOff(
    proposal: PendingProseProposal,
    current: ProseStagingScope | null,
    nonce: number,
  ): HandOffResult;
  notice(
    pane: StagingPane,
    nonce: number,
  ): ReproposalNotice | false | undefined;
  matches(pending: PendingProseProposal, pane: StagingPane): boolean;
  original(pending: PendingProseProposal): boolean;
}

export interface ReproposalNotice {
  cancelled(): boolean;
  release(reason: ReproposalReleaseReason): void;
  deliver(proposal: PendingProseProposal, blocked: boolean): boolean;
}

export function isReproposalPriorityHeld(now = Date.now()) {
  const hold = state().reproposalHold;
  return hold !== null && now < hold.expiresAt;
}

// 取得側だけがこのモジュールを読み、受取側へは保持を通して同期で渡す。
export function acquireReproposalPriority(
  input: ProseStagingScope,
  stagingId: string,
): ReproposalPriorityHold | null {
  const now = Date.now();
  if (isReproposalPriorityHeld(now)) return null;
  state().reproposalHold?.release("expired");
  const scope = Object.freeze({ ...input });
  const { sceneId } = scope;
  const key = documentKeyForEditor("scene", sceneId);
  const watch = proseRevertWatch.get(sceneId);
  let owner: StagingPane | undefined;
  let delivered: PendingProseProposal | undefined;
  let latest: number | undefined;
  let ended: ReproposalReleaseReason | undefined;
  const active = () => state().reproposalHold === hold;
  const release = (reason: ReproposalReleaseReason) => {
    if (active()) hold.release(reason);
  };
  const checkTime = () => {
    if (Date.now() >= hold.expiresAt) release("expired");
  };
  const hold: ReproposalPriorityHold = {
    token: Symbol(),
    scope,
    stagingId,
    expiresAt: now + REPROPOSAL_PRIORITY_MS,
    bind(pane) {
      if (!active()) return;
      if (!owner && sameScope(scope, currentScope(pane))) {
        owner = pane;
        if (latest === undefined) pane.awaiting = hold;
      }
      if (owner === pane && !sameScope(scope, currentScope(pane)))
        release(pane.sceneId === sceneId ? "scope-changed" : "left-scene");
    },
    leave(pane) {
      if (owner === pane) release("left-scene");
    },
    skipDisplay(hasEditor) {
      // 排他中は EditorPane が一時的に editor を外す。解除か期限まで引渡しを続ける。
      if (hasEditor) release("suppressed");
      else if (!isExclusiveDocumentLeaseActive(key)) release("no-target");
    },
    release(reason) {
      if (!active()) return;
      ended = reason;
      clearTimeout(timer);
      for (const dispose of disposers) dispose();
      const { pending } = state();
      const keep =
        pending === delivered &&
        (reason === "expired" ||
          reason === "lease-released" ||
          reason === "shown");
      store.setState({
        reproposalHold: null,
        lastReleaseReason: reason,
        ...(pending?.stagingId === stagingId && !keep && { pending: null }),
      });
    },
    original(pending) {
      return (
        pending !== delivered &&
        pending.stagingId === stagingId &&
        pending.sceneId === sceneId
      );
    },
    matches(pending, pane) {
      if (pending.sceneId !== sceneId || pending.stagingId !== stagingId)
        return false;
      hold.bind(pane);
      checkTime();
      return active() && owner === pane;
    },
    supersede() {
      const { pending, supersededRequest } = state();
      if (!active() || (pending && pending.stagingId !== stagingId))
        return false;
      if (pending !== delivered && latest === undefined) {
        store.setState({
          pending: null,
          supersededRequest: {
            stagingId,
            epoch: (supersededRequest?.epoch ?? 0) + 1,
          },
        });
      }
      return true;
    },
    handOff(proposal, current, nonce) {
      if (!active()) return { ok: false, reason: "no-hold" };
      if (nonce !== state().resurfaceNonce)
        return { ok: false, reason: "stale-notice" };
      if (!isReproposalPriorityHeld()) {
        release("expired");
        return { ok: false, reason: "expired" };
      }
      if (
        !sameScope(scope, current) ||
        proposal.sceneId !== sceneId ||
        proposal.stagingId !== stagingId
      ) {
        release("scope-changed");
        return { ok: false, reason: "scope-mismatch" };
      }
      if (
        state().pending?.stagingId === stagingId ||
        useInlineAiStore.getState().stagingId === stagingId
      )
        return { ok: false, reason: "duplicate" };
      delivered = proposal;
      state().enqueue(proposal);
      return { ok: true };
    },
    notice(pane, nonce) {
      if (pane.sceneId !== sceneId) return;
      hold.bind(pane);
      if (owner !== pane) return false;
      pane.awaiting = undefined;
      checkTime();
      if (active() && !hold.supersede()) {
        release("superseded");
        return false;
      }
      latest = nonce;
      const cancelled = () => {
        if (
          latest !== nonce ||
          (ended && ended !== "expired" && ended !== "lease-released")
        )
          return true;
        if (!sameScope(scope, currentScope(pane))) {
          release("scope-changed");
          return true;
        }
        checkTime();
        return false;
      };
      if (cancelled()) return false;
      return {
        cancelled,
        release(reason) {
          if (!cancelled()) release(reason);
        },
        deliver(proposal, blocked) {
          if (!active()) return false;
          if (blocked) release("suppressed");
          else {
            const result = hold.handOff(proposal, currentScope(pane), nonce);
            if (
              !result.ok &&
              result.reason === "stale-notice" &&
              latest === nonce
            )
              release("scope-changed");
            if (!result.ok && result.reason === "expired") return false;
          }
          return true;
        },
      };
    },
  };
  const reset = () => release("workspace-reset");
  const revision = getWorkspaceBindingRevision();
  const timer = setTimeout(() => release("expired"), REPROPOSAL_PRIORITY_MS);
  const disposers = [
    subscribeCurrentWorkspaceIdentity(() => {
      if (revision !== getWorkspaceBindingRevision()) reset();
    }),
    subscribeCurrentProjectChange(reset),
    subscribeExclusiveDocumentLease(key, () => {
      if (!isExclusiveDocumentLeaseActive(key)) release("lease-released");
    }),
    subscribeQuiescenceLease(({ active }) => {
      if (!active) release("lease-released");
    }),
    store.subscribe(({ pending }, previous) => {
      if (
        pending &&
        pending !== previous.pending &&
        pending.stagingId !== stagingId
      )
        release("superseded");
    }),
  ];
  if (watch?.stagingId === stagingId)
    disposers.push(
      subscribeAutoSaveUnsavedState(() => {
        if (
          latest !== undefined ||
          proseRevertWatch.get(sceneId) === watch ||
          hasPendingCoordinatedDocumentMutation(key)
        )
          return;
        release(
          useEditorSessionStore.getState().isDocumentDirty(key)
            ? "save-failed"
            : "normal-save",
        );
      }),
    );
  store.setState({ reproposalHold: hold });
  return hold;
}
