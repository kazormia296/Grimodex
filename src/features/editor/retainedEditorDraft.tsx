import type { Editor, JSONContent } from "@tiptap/core";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { retainedDraftFor } from "./editorSaveRegistry";
import type { LoadedEditorBinding } from "./document/types";
function DraftChoice({ choose }: { choose: (restore: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 text-sm">
      <p role="status">{t("sceneLoad.retainedDraft")}</p>
      {([true, false] as const).map((restore) => (
        <button
          key={String(restore)}
          type="button"
          className="mr-2 rounded border px-2 py-1"
          onClick={() => choose(restore)}
        >
          {t(restore ? "sceneLoad.restoreDraft" : "sceneLoad.openSavedBody")}
        </button>
      ))}
    </div>
  );
}

export function chooseDraft(
  signal: AbortSignal,
  show: (choice: ReactNode) => void,
) {
  return new Promise<boolean>((resolve) => {
    const abort = () => choose(false);
    const choose = (restore: boolean) => {
      signal.removeEventListener("abort", abort);
      resolve(restore);
    };
    signal.addEventListener("abort", abort, { once: true });
    show(<DraftChoice choose={choose} />);
  });
}
export function restoreDraftBody(
  editor: Editor,
  binding: LoadedEditorBinding,
  draft: NonNullable<ReturnType<typeof retainedDraftFor>>,
): LoadedEditorBinding {
  editor.commands.setContent(draft.prosemirror as JSONContent, {
    emitUpdate: false,
    errorOnInvalidContent: true,
  });
  return {
    ...binding,
    loadedVersion: draft.base.version,
    restoredFrom: draft.instanceId,
  };
}
