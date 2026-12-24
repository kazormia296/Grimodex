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
  createdSessionId: string | null;
  pendingTarget: Target | null;
  acceptedId: string | null;
  outcome: Outcome | null;
  notices: readonly number[];
  offer(attachment: Attachment): void;
  remove(id: string): void;
  begin(id: string | null): void;
  bindCreatedSession(id: string, sessionId: string): void;
  finish(id: string): void;
  record(id: string, outcome: Outcome): void;
  accept(id: string): void;
  reject(id: string, reason: Rejection, resend?: boolean): void;
  syncTarget(target: Target): void;
}
const empty = {
  attachment: null,
  target: null,
  preparingId: null,
  createdSessionId: null,
  pendingTarget: null,
  acceptedId: null,
  outcome: null,
  notices: [],
};
export const useRelationPathAttachmentStore = create<State>((set, get) => {
  const matches = (id: string) =>
    (get().attachment?.id ?? get().acceptedId) === id;
  return {
    ...empty,
    offer: (attachment) =>
      set({
        attachment,
        target: attachment.target,
        createdSessionId: null,
        acceptedId: null,
        outcome: null,
        notices: get().attachment ? [6] : [],
      }),
    remove: (id) => {
      if (get().attachment?.id === id && !get().preparingId) set(empty);
    },
    begin: (id) => {
      if (id === (get().attachment?.id ?? null))
        set({
          preparingId: id,
          createdSessionId: null,
          acceptedId: null,
          outcome: null,
          notices: [],
        });
    },
    bindCreatedSession: (id, sessionId) => {
      const { preparingId, attachment } = get();
      if (
        preparingId !== id ||
        attachment?.id !== id ||
        attachment.target.sessionId !== null
      )
        return;
      const target = { ...attachment.target, sessionId };
      set({
        createdSessionId: sessionId,
        target,
        attachment: { ...attachment, target },
      });
    },
    finish: (id) => {
      const { preparingId, target, pendingTarget } = get();
      if (preparingId !== id) return;
      if (
        pendingTarget &&
        target &&
        !sameRelationPathTarget(target, pendingTarget)
      )
        set(empty);
      else set({ preparingId: null, pendingTarget: null });
    },
    record: (id, outcome) => {
      if (matches(id))
        set({
          outcome,
          notices: outcome === "resendDropped" ? [] : noticesByOutcome[outcome],
        });
    },
    accept: (id) => {
      const { attachment, acceptedId, outcome } = get();
      if (attachment?.id === id && outcome === "included")
        set({ attachment: null, acceptedId: id });
      else if (acceptedId === id && outcome === "resendDropped")
        set({ notices: noticesByOutcome.resendDropped });
    },
    reject: (id, reason, resend) => {
      if (!matches(id)) return;
      const { attachment } = get();
      if (resend) set({ outcome: null, notices: [10] });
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
