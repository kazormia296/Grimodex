import { subscribeQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { subscribeCurrentProjectChange } from "@/application/project/currentProjectAuthority";
import {
  documentKeyForEditor,
  encodeDocumentKey,
  type EncodedDocumentKey,
} from "@/features/editor/document/documentKey";
import {
  currentDocumentMutationSettled,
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
  stagingPanes,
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
  latest?: number;
  late?: {
    receipt: ReproposalReceipt | false;
    expiresAt: number;
    clear(): void;
  };
}

export interface ReproposalReceipt {
  readonly scope: ProseStagingScope;
  readonly pane: StagingPane;
  matches(pane: StagingPane): boolean;
}

function receiptFor(
  scope: ProseStagingScope,
  pane: StagingPane,
): ReproposalReceipt {
  return {
    scope,
    pane,
    matches(current) {
      return pane === current && sameScope(scope, currentScope(current));
    },
  };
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
  saving?: Promise<void>;
  bind(pane: StagingPane): void;
  leave(pane: StagingPane): void;
  skipDisplay(hasEditor: boolean): void;
  show(
    start: () => boolean | Promise<boolean>,
    finish?: (started: boolean) => void,
    fail?: (error: unknown) => void,
  ): void;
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
  readonly receipt: ReproposalReceipt;
  cancelled(): boolean;
  release(reason: ReproposalReleaseReason): void;
  deliver(proposal: PendingProseProposal, blocked: boolean): boolean;
}

// 優先なしで読込を続けるときは、新しい保持にも別の pending にも触れない。
function occupied() {
  const { reproposalHold, pending } = state();
  return reproposalHold !== null || pending !== null;
}

// 応答が返らなくても、期限や離脱でペインへの参照を外す。
function onSaveSettled(saving: Promise<void>, clear: () => void) {
  let notify: (() => void) | undefined = clear;
  const settled = () => notify?.();
  void saving.then(settled, settled);
  return () => {
    notify = undefined;
  };
}

// 取消の通知は保存の決着前に届く。決着後の独立した通知には引き継がない。
function expectLateNotice(
  pane: StagingPane,
  saving: Promise<void> | undefined,
  receipt: ReproposalReceipt | false,
) {
  if (!saving) return;
  const revision = getWorkspaceBindingRevision();
  const clear = () => {
    if (pane.late?.clear === clear) pane.late = undefined;
    clearTimeout(timer);
    unsubscribe();
    unsubscribeWorkspace();
    unsubscribeProject();
  };
  const unsubscribe = onSaveSettled(saving, clear);
  // 作業場・作品の切替で、解除済みの遅着の印とタイマーを残さない。
  const unsubscribeWorkspace = subscribeCurrentWorkspaceIdentity(() => {
    if (revision !== getWorkspaceBindingRevision()) clear();
  });
  const unsubscribeProject = subscribeCurrentProjectChange(clear);
  const timer = setTimeout(clear, REPROPOSAL_PRIORITY_MS);
  pane.late = {
    receipt,
    expiresAt: Date.now() + REPROPOSAL_PRIORITY_MS,
    clear,
  };
}

// 初回取得で接続する。保持を参照し続けず、期限後も同じペインで通知と表示を照合する。
const receiver = {
  update(pane: StagingPane, leaving = false) {
    const hold = state().reproposalHold;
    if (leaving) {
      hold?.leave(pane);
      pane.latest = undefined;
      pane.late?.clear();
    } else hold?.bind(pane);
    const receipt = state().pending?.receipt;
    if (receipt?.pane === pane && (leaving || !receipt.matches(pane)))
      state().clear();
  },
  notice(
    pane: StagingPane,
    nonce: number,
  ): ReproposalNotice | false | undefined {
    const late = pane.late;
    late?.clear();
    const notice = state().reproposalHold?.notice(pane, nonce);
    if (notice !== undefined) return notice;
    if (pane.latest !== undefined) pane.latest = nonce;
    if (!late || Date.now() >= late.expiresAt) return;
    const { receipt } = late;
    if (!receipt) return false;
    return {
      receipt,
      cancelled: () =>
        pane.latest !== nonce || !receipt.matches(pane) || occupied(),
      release() {},
      deliver: () => false,
    };
  },
};
export type ReproposalReceiver = typeof receiver;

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
  let notified = false;
  let invalidated = false;
  let sceneNonce = state().resurfaceNonce;
  const active = () => state().reproposalHold === hold;
  const release = (reason: ReproposalReleaseReason) => {
    if (active()) hold.release(reason);
  };
  const checkTime = () => {
    if (Date.now() >= hold.expiresAt) release("expired");
  };
  const attach = (pane: StagingPane) => {
    if (owner || !sameScope(scope, currentScope(pane))) return;
    owner = pane;
    pane.awaiting = hold;
    pane.latest ??= state().resurfaceNonce;
    pane.late?.clear();
    const loaded = pane.projection?.documentKeyRef?.current;
    if (loaded && scope.documentKey !== encodeDocumentKey(key)) {
      unsubscribeLease();
      unsubscribeLease = subscribeLease(loaded);
    }
  };
  const hold: ReproposalPriorityHold = {
    token: Symbol(),
    scope,
    stagingId,
    expiresAt: now + REPROPOSAL_PRIORITY_MS,
    bind(pane) {
      if (!active()) return;
      attach(pane);
      if (owner === pane && !sameScope(scope, currentScope(pane)))
        release(pane.sceneId === sceneId ? "scope-changed" : "left-scene");
    },
    leave(pane) {
      if (owner === pane) release("left-scene");
    },
    skipDisplay(hasEditor) {
      // 排他中は EditorPane が一時的に editor を外す。解除か期限まで引渡しを続ける。
      if (hasEditor) release("suppressed");
      else if (
        !isExclusiveDocumentLeaseActive(
          owner?.projection?.documentKeyRef?.current ?? key,
        )
      )
        release("no-target");
    },
    show(
      start,
      finish = (started) => release(started ? "shown" : "show-failed"),
      fail = () => release("show-failed"),
    ) {
      let started;
      try {
        started = start();
      } catch (error) {
        fail(error);
        return;
      }
      if (typeof started === "boolean") finish(started);
      else void started.then(finish, fail);
    },
    release(reason) {
      if (!active()) return;
      clearTimeout(timer);
      for (const dispose of disposers) dispose();
      if (owner?.awaiting === hold) {
        owner.awaiting = undefined;
        // 失効の時点で保存が列に入っている時だけ、その保存の決着まで遅着の印を残す。
        // 後の通常の保存が書いた通知は、この印の外で通常の経路が受ける。
        if (
          (reason === "superseded" ||
            reason === "expired" ||
            reason === "lease-released" ||
            reason === "scope-changed") &&
          hasPendingCoordinatedDocumentMutation(key)
        )
          expectLateNotice(
            owner,
            hold.saving ?? currentDocumentMutationSettled(key),
            reason === "superseded" ? false : receiptFor(scope, owner),
          );
      }
      const lostScope =
        reason === "left-scene" ||
        reason === "scope-changed" ||
        reason === "workspace-reset";
      invalidated = lostScope || reason === "superseded";
      const { pending } = state();
      store.setState({
        reproposalHold: null,
        lastReleaseReason: reason,
        ...(pending?.stagingId === stagingId &&
          pending.sceneId === sceneId &&
          (!pending.receipt || lostScope) && { pending: null }),
      });
    },
    original(pending) {
      return (
        !pending.receipt &&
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
      const { pending } = state();
      if (!active() || (pending && pending.stagingId !== stagingId))
        return false;
      if (pending && !notified && hold.original(pending)) state().clear();
      return true;
    },
    handOff(proposal, current, nonce) {
      if (!active() || !owner) return { ok: false, reason: "no-hold" };
      if (nonce !== sceneNonce) return { ok: false, reason: "stale-notice" };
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
      if (useInlineAiStore.getState().stagingId === stagingId) {
        release("shown");
        return { ok: false, reason: "duplicate" };
      }
      if (state().pending?.stagingId === stagingId)
        return { ok: false, reason: "duplicate" };
      state().enqueue({ ...proposal, receipt: receiptFor(scope, owner) });
      return { ok: true };
    },
    notice(pane, nonce) {
      if (pane.sceneId !== sceneId) return;
      hold.bind(pane);
      if (!owner) {
        release("no-target");
        return;
      }
      if (owner !== pane) return false;
      pane.latest = nonce;
      if (pane.awaiting === hold) pane.awaiting = undefined;
      checkTime();
      if (active() && !hold.supersede()) {
        release("superseded");
        return false;
      }
      notified = true;
      const receipt = receiptFor(scope, pane);
      const cancelled = () => {
        if (pane.latest !== nonce || invalidated) return true;
        if (!receipt.matches(pane)) {
          release("scope-changed");
          return true;
        }
        checkTime();
        return !active() && occupied();
      };
      if (cancelled()) return false;
      return {
        receipt,
        cancelled,
        release(reason) {
          if (!cancelled()) release(reason);
        },
        deliver(proposal, blocked) {
          if (blocked) release("suppressed");
          if (!active()) return cancelled();
          const result = hold.handOff(proposal, currentScope(pane), nonce);
          if (
            !result.ok &&
            result.reason === "stale-notice" &&
            pane.latest === nonce
          )
            release("scope-changed");
          if (!result.ok && result.reason === "expired") return cancelled();
          return true;
        },
      };
    },
  };
  const reset = () => release("workspace-reset");
  const revision = getWorkspaceBindingRevision();
  const timer = setTimeout(() => release("expired"), REPROPOSAL_PRIORITY_MS);
  const subscribeLease = (target: typeof key) =>
    subscribeExclusiveDocumentLease(target, () => {
      if (!isExclusiveDocumentLeaseActive(target)) release("lease-released");
    });
  let unsubscribeLease = subscribeLease(key);
  const disposers = [
    subscribeCurrentWorkspaceIdentity(() => {
      if (revision !== getWorkspaceBindingRevision()) reset();
    }),
    subscribeCurrentProjectChange(reset),
    () => unsubscribeLease(),
    subscribeQuiescenceLease(({ active }) => {
      if (!active) release("lease-released");
    }),
    store.subscribe((next, previous) => {
      if (
        next.resurfaceNonce !== previous.resurfaceNonce &&
        next.resurfaceSceneId === sceneId
      )
        sceneNonce = next.resurfaceNonce;
      const { pending } = next;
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
          notified ||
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
  for (const pane of stagingPanes) attach(pane);
  store.setState({ reproposalHold: hold, receiver });
  return hold;
}
