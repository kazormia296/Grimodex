import i18next from "i18next";
import { toast } from "sonner";
import { isUnknownPhaseOverride } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { DocumentKey } from "../document/documentKey";

/** 現在の Phase 設定で本文を AI に送れることを確認する。 */
export function assertInlineAiPhaseBodyCanSend(
  documentKey: DocumentKey | null | undefined,
): void {
  if (documentKey?.kind !== "codex" || documentKey.phaseId === null) return;
  const phase = usePhaseStore
    .getState()
    .phasesByEntry[
      documentKey.id
    ]?.find(({ id }) => id === documentKey.phaseId);
  if (!phase || isUnknownPhaseOverride(phase.contextModeOverride)) {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  if (phase.contextModeOverride === "hidden") {
    blockPhaseBody("inlineAi.phaseBodyHidden");
  }
}

export class InlineAiPhaseBodyBlockedError extends Error {
  constructor() {
    super("Inline AI Phase body cannot be sent");
  }
}

export function isInlineAiPhaseBodyBlocked(
  documentKey: DocumentKey | null | undefined,
): boolean {
  try {
    assertInlineAiPhaseBodyCanSend(documentKey);
    return false;
  } catch (error) {
    if (error instanceof InlineAiPhaseBodyBlockedError) return true;
    throw error;
  }
}

function blockPhaseBody(key: string): never {
  toast.info(i18next.t(key), { id: key });
  throw new InlineAiPhaseBodyBlockedError();
}

// A/B の各枠は先頭メッセージの参照を保つ。文書キーは監査や IPC の payload に含めない。
const promptDocuments = new WeakMap<object, DocumentKey | null>();

export function bindInlineAiPrompt<T extends object[]>(
  messages: T,
  documentKey: DocumentKey | null,
): T {
  promptDocuments.set(messages[0], documentKey);
  return messages;
}

export function assertInlineAiPromptCanSend(
  messages: readonly object[],
  requireBinding: boolean,
): void {
  const documentKey = inlineAiPromptDocument(messages);
  if (requireBinding && documentKey === undefined) {
    blockPhaseBody("inlineAi.phaseVisibilityUnavailable");
  }
  assertInlineAiPhaseBodyCanSend(documentKey);
}

export function inlineAiPromptDocument(messages: readonly object[]) {
  return promptDocuments.get(messages[0]);
}
