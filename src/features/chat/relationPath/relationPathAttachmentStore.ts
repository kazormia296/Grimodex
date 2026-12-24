import { create } from "zustand";
import { resolveScopeSessionKey, scopeSessionKeysEqual } from "../chatScope";
import type { ChatRelationPathAttachment as Attachment } from "./relationPathAttachment";

type Target = Attachment["target"];
const noticesByOutcome = {
  included: [],
  webSearch: [12],
  codexTransport: [13],
  resendDropped: [14],
} as const;
type Outcome = keyof typeof noticesByOutcome;
type Rejection =
  | "missing"
  | "hidden"
  | "unavailable"
  | Pick<Attachment, "shownText" | "shownDecisions">;
const scopeKey = (t: Target) =>
  resolveScopeSessionKey(t.chatScope, t.activeSceneId, t.scopeAnchorId);
export function sameRelationPathTarget(a: Target, b: Target) {
  return (
    a.workspacePath === b.workspacePath &&
    a.workspaceOpenRevision === b.workspaceOpenRevision &&
    a.projectId === b.projectId &&
    a.chatScope === b.chatScope &&
    scopeSessionKeysEqual(scopeKey(a), scopeKey(b)) &&
    a.sessionId === b.sessionId
  );
}

interface State {
  attachment: Attachment | null;
  target: Target | null;
  preparingId: string | null;
  checkingRetry: boolean;
  preparationToken: number | null;
  removedRetryToken: number | null;
  replacementRetryToken: number | null;
  includedToken: number | null;
  createdSessionId: string | null;
  pendingTarget: Target | null;
  acceptedId: string | null;
  outcome: Outcome | null;
  notices: readonly number[];
  offer(attachment: Attachment): void;
  remove(id: string): void;
  begin(id: string, acceptedRetry?: boolean): number | undefined;
  startRetryCheck(token: number): void;
  bindCreatedSession(
    token: number | null,
    sessionId: string,
    source: Target,
  ): void;
  finish(token: number): void;
  record(token: number, outcome: Outcome): void;
  accept(token: number): void;
  /** 戻り値が true なら、知らせだけで済ませて一般のエラーは出さない。 */
  reject(token: number, reason: Rejection, resend?: boolean): boolean;
  rejectPendingExclusion(token: number): boolean;
  syncTarget(target: Target): void;
}

export function selectNextRelationPathAttachment({
  attachment,
  preparingId,
  checkingRetry,
}: Pick<State, "attachment" | "preparingId" | "checkingRetry">) {
  return attachment?.id === preparingId && !checkingRetry ? null : attachment;
}

const empty = {
  attachment: null,
  target: null,
  preparingId: null,
  checkingRetry: false,
  preparationToken: null,
  removedRetryToken: null,
  replacementRetryToken: null,
  includedToken: null,
  createdSessionId: null,
  pendingTarget: null,
  acceptedId: null,
  outcome: null,
  notices: [],
};
export const useRelationPathAttachmentStore = create<State>((set, get) => {
  let sequence = 0;
  const matches = (token: number) => {
    const { attachment, acceptedId, preparingId, preparationToken } = get();
    return (
      token === preparationToken &&
      (attachment?.id ?? acceptedId) === preparingId
    );
  };
  const finish = (
    token: number,
    result?: Pick<State, "outcome" | "notices">,
  ) => {
    const { preparationToken, target, pendingTarget } = get();
    if (preparationToken !== token) {
      const { removedRetryToken, attachment } = get();
      if (removedRetryToken !== token) return;
      if (attachment)
        return set({
          removedRetryToken: null,
          replacementRetryToken: null,
          ...result,
        });
      if (!result) return set(empty);
    }
    if (
      pendingTarget &&
      target &&
      !sameRelationPathTarget(target, pendingTarget)
    )
      set(empty);
    else
      set({
        preparingId: null,
        checkingRetry: false,
        preparationToken: null,
        removedRetryToken: null,
        replacementRetryToken: null,
        includedToken: null,
        pendingTarget: null,
        ...result,
      });
  };
  const rejectRetry = (token: number) =>
    finish(token, { outcome: null, notices: [10, 11] });
  return {
    ...empty,
    offer: (attachment) =>
      set({
        replacementRetryToken:
          get().preparingId || get().removedRetryToken !== null
            ? (get().preparationToken ?? get().removedRetryToken)
            : get().replacementRetryToken,
        attachment,
        target: attachment.target,
        createdSessionId: null,
        acceptedId: null,
        outcome: null,
        notices: get().attachment ? [6] : [],
      }),
    remove: (id) => {
      const state = get();
      if (
        (state.preparingId === id && !state.checkingRetry) ||
        (state.attachment?.id ?? state.acceptedId) !== id
      )
        return;
      if (state.preparingId === id) {
        // 道の受付権は捨て、再確認が戻るまで明示的に外した印だけを区別する。
        set({
          ...empty,
          removedRetryToken: state.preparationToken,
          target: state.target,
          pendingTarget: state.pendingTarget,
        });
      } else if (
        state.removedRetryToken !== null ||
        state.replacementRetryToken !== null
      )
        set({ attachment: null, notices: [] });
      else if (state.preparingId)
        set({ attachment: null, target: null, notices: [] });
      else set(empty);
    },
    begin: (id, acceptedRetry) => {
      const { attachment, acceptedId } = get();
      if (id !== (acceptedRetry ? acceptedId : attachment?.id)) return;
      const token = ++sequence;
      set({
        preparingId: id,
        checkingRetry: false,
        preparationToken: token,
        removedRetryToken: null,
        replacementRetryToken: null,
        includedToken: null,
        createdSessionId: null,
        outcome: null,
        notices: [],
      });
      return token;
    },
    startRetryCheck: (token) => {
      if (matches(token)) set({ checkingRetry: true });
    },
    bindCreatedSession: (token, sessionId, source) => {
      const { preparationToken, preparingId, attachment } = get();
      if (
        preparationToken !== token ||
        !attachment ||
        source.sessionId !== null ||
        !sameRelationPathTarget(attachment.target, source)
      )
        return;
      const target = { ...attachment.target, sessionId };
      set({
        createdSessionId: attachment.id === preparingId ? sessionId : null,
        target,
        attachment: { ...attachment, target },
      });
    },
    finish,
    record: (token, outcome) => {
      if (get().preparationToken !== token) return;
      // 次の道が選ばれていても、今回実際に添えたかは受付時に必要。
      const includedToken = outcome === "included" ? token : null;
      if (!matches(token)) set({ includedToken, checkingRetry: false });
      else
        set({
          includedToken,
          checkingRetry: false,
          outcome,
          notices: outcome === "resendDropped" ? [] : noticesByOutcome[outcome],
        });
    },
    accept: (token) => {
      if (!matches(token)) return;
      const { attachment, outcome, preparingId: id } = get();
      if (attachment?.id === id && outcome === "included")
        set({ attachment: null, acceptedId: id });
      else if (outcome === "resendDropped")
        set({
          attachment: null,
          acceptedId: null,
          notices: noticesByOutcome.resendDropped,
        });
    },
    rejectPendingExclusion: (token) => {
      // 道を外しても、除外の保存中は本文の送信自体を見送る。
      const { preparationToken, removedRetryToken, replacementRetryToken } =
        get();
      if (
        token !== preparationToken &&
        token !== removedRetryToken &&
        token !== replacementRetryToken
      )
        return false;
      rejectRetry(token);
      return true;
    },
    reject: (token, reason, resend) => {
      if (!matches(token)) {
        // 初回の確認中に道を入れ替えた時は、新しい道を残し、見送りだけを知らせる。
        const { preparationToken, replacementRetryToken } = get();
        if (
          resend ||
          token !== preparationToken ||
          token !== replacementRetryToken
        )
          return false;
        set({ outcome: null, notices: [11] });
        return true;
      }
      const { attachment } = get();
      if (resend) rejectRetry(token);
      else if (typeof reason !== "string" && attachment) {
        const { shownText, shownDecisions } = reason;
        set({
          attachment: { ...attachment, shownText, shownDecisions },
          outcome: null,
          notices: [7],
        });
      } else if (typeof reason === "string")
        set({
          attachment: reason === "unavailable" ? attachment : null,
          outcome: null,
          notices: [{ hidden: 8, missing: 9, unavailable: 10 }[reason], 11],
        });
      return false;
    },
    syncTarget: (next) => {
      const { target, attachment, preparingId } = get();
      if (!target) return;
      const pendingScene =
        target.chatScope === "scene" &&
        !target.activeSceneId &&
        !target.sessionId &&
        next.activeSceneId;
      const bound = pendingScene
        ? { ...target, activeSceneId: next.activeSceneId }
        : target;
      if (!sameRelationPathTarget(bound, next)) {
        set(preparingId ? { pendingTarget: next } : empty);
      } else if (bound !== target || get().pendingTarget) {
        set({
          pendingTarget: null,
          target: next,
          attachment: attachment && { ...attachment, target: next },
        });
      }
    },
  };
});
