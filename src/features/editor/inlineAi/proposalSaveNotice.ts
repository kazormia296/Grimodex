import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import {
  useProseStagingStore,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  hasPendingOrFailedAutoSaveForDocument,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { debugLog, errorDetail } from "@/lib/debugLog";
import i18next from "@/lib/i18n";
import type { DocumentKey } from "../document/documentKey";
import {
  currentDocumentMutationSettled,
  hasPendingCoordinatedDocumentMutation,
  subscribeExclusiveDocumentLease,
} from "../document/documentSaveCoordinator";
import { useEditorSessionStore } from "../editorSessionStore";
import { useInlineAiStore } from "./inlineAiStore";

type Decision = "wait" | "notify" | "unavailable" | "stop";

export interface ProposalSaveGuard {
  key: DocumentKey;
  stagingId: string;
  authority: MutationAuthority;
  reloadNonce: number | undefined;
  active: boolean;
  stop: () => void;
  watch?: { check: () => void; unsubscribe: () => void };
}

export function watchProposalSave(
  guard: ProposalSaveGuard,
  editor: () => Editor | null,
  loadRemaining: () => Promise<PendingProseProposal | null>,
  canResumeAfterSave: (row: PendingProseProposal) => boolean,
) {
  const { key, stagingId } = guard;
  const stateKey = externalDocumentStateKey(key);
  let tail: Promise<void> | undefined;
  let checking = false;
  let queued = false;

  async function decide(): Promise<Decision> {
    function blocked() {
      if (
        !guard.active ||
        !isCurrentMutationAuthority(guard.authority) ||
        useExternalWriteStore.getState().reloadNonce[stateKey] !==
          guard.reloadNonce
      )
        return "stop";
      if (hasPendingCoordinatedDocumentMutation(key)) {
        // 排他だけなら末尾は無く、解除の通知で再照合する。
        if (!tail) {
          tail = currentDocumentMutationSettled(key);
          void tail?.then(() => {
            tail = undefined;
            check();
          });
        }
        return "wait";
      }
      if (
        useEditorSessionStore.getState().isDocumentDirty(key) ||
        hasPendingOrFailedAutoSaveForDocument(key, true) ||
        useInlineAiStore.getState().status !== "idle"
      )
        return "wait";
    }

    const before = blocked();
    if (before) return before;
    const row = await loadRemaining().catch((error) => {
      if (guard.active)
        debugLog.warn(
          "proseStaging",
          "proposal 再ロードに失敗",
          errorDetail(error),
        );
      return null;
    });
    if (!row) return "stop";
    const after = blocked();
    if (after) return after;
    if (
      useProseStagingStore.getState().pending?.stagingId === stagingId ||
      useInlineAiStore.getState().stagingId === stagingId
    )
      return "stop";
    const { mode, replaceFrom: from, replaceTo: to } = row;
    if (mode === "replace" && from != null && to != null) {
      const current = editor();
      if (!current || current.isDestroyed) return "stop";
      if (
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        from > to ||
        to > current.state.doc.content.size
      )
        return "unavailable";
    }
    return canResumeAfterSave(row) ? "stop" : "notify";
  }

  function check() {
    if (!guard.active || queued) return;
    queued = true;
    if (!checking) queueMicrotask(run);
  }

  async function run() {
    if (!guard.active) return;
    queued = false;
    checking = true;
    const result = await decide();
    if (!guard.active) return;
    checking = false;
    if (result === "wait") {
      if (queued) queueMicrotask(run);
      return;
    }
    guard.stop();
    if (result === "stop") return;
    toast.info(
      i18next.t(
        result === "unavailable"
          ? "inlineAi.proposalSaveConfirmedUnavailable"
          : "inlineAi.proposalSaveConfirmed",
      ),
    );
  }

  const offDirty = useEditorSessionStore.subscribe(check);
  const offAutoSave = subscribeAutoSaveUnsavedState(check);
  const offLease = subscribeExclusiveDocumentLease(key, check);
  check();
  return {
    check,
    unsubscribe() {
      offDirty();
      offAutoSave();
      offLease();
    },
  };
}
