import { PluginKey } from "@tiptap/pm/state";
import type { Node } from "@tiptap/pm/model";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import type { DocumentKey } from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import type { retainedDraftFor } from "./editorSaveRegistry";

type PendingPhaseCopy = {
  draft?: NonNullable<ReturnType<typeof retainedDraftFor>>;
  restored?: LoadedEditorBinding;
  savedBody?: Node;
};

// 同じ時期でも、読み直した表示には前の表示の選択を引き継がない。
export const phaseBodyCopy = new WeakMap<
  DocumentKey,
  PendingPhaseCopy | "chosen"
>();

export function pendingPhaseCopy(key: DocumentKey | null) {
  const state = key && phaseBodyCopy.get(key);
  return state === "chosen" ? null : state;
}

export const phaseCopyPlugin = new PluginKey<() => void>("phaseCopy");

// 並びは全時期で、本文と公開設定は表示中の出所で照合する。
export function phaseStructureKey(phases: CodexEntryPhase[] | null) {
  return phases === null
    ? "unloaded"
    : phases
        .map(
          (phase) =>
            `${phase.id}\u0000${phase.anchorNodeId ?? ""}\u0000${phase.createdAt}`,
        )
        .join("\u0001");
}
