import type { Editor, JSONContent } from "@tiptap/core";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { retainedDraftFor } from "./editorSaveRegistry";
import type { DocumentKey } from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";

function DraftChoice({
  choose,
  restorable,
}: {
  choose: (restore: boolean) => void;
  restorable: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 text-sm">
      <p role="status">{t("sceneLoad.retainedDraft")}</p>
      {([true, false] as const)
        .filter((restore) => restorable || !restore)
        .map((restore) => (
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
  restorable: boolean,
) {
  return new Promise<boolean>((resolve) => {
    const abort = () => choose(false);
    const choose = (restore: boolean) => {
      signal.removeEventListener("abort", abort);
      resolve(restore);
    };
    signal.addEventListener("abort", abort, { once: true });
    show(<DraftChoice choose={choose} restorable={restorable} />);
  });
}
/**
 * 戻す置き場の列を決める。組の列（退避の時の paired）を土台に、次を当てる。
 * - 選ぶ画面の時点にあって、今は無い行は外す（画面の後に外した）。
 * - 選ぶ画面の時点から内容が変わった行は、今の版にする（画面の後に変えた）。
 * - 組に無い行のうち、DB の列（readDoc）に無いもの（生成など）は残す。
 *   DB の列にあるものは組の本文が配置した分なので残さない。ただし画面の後に変えた行は残す。
 */
export function mergeRestoredBeats(
  paired: UnplacedBeat[],
  readDoc: string,
  shown: UnplacedBeat[],
  now: UnplacedBeat[],
): UnplacedBeat[] {
  const readIds = new Set(
    (JSON.parse(readDoc) as { id: string }[]).map((beat) => beat.id),
  );
  const shownById = new Map(shown.map((beat) => [beat.id, beat]));
  const nowById = new Map(now.map((beat) => [beat.id, beat]));
  const pairedIds = new Set(paired.map((beat) => beat.id));
  const changedSinceShown = (id: string) => {
    const before = shownById.get(id);
    const after = nowById.get(id);
    return (
      before !== undefined &&
      after !== undefined &&
      JSON.stringify(before) !== JSON.stringify(after)
    );
  };
  const kept = paired.flatMap((beat) => {
    const after = nowById.get(beat.id);
    if (shownById.has(beat.id) && !after) return [];
    if (after && changedSinceShown(beat.id)) return [after];
    return [beat];
  });
  const added = now.filter(
    (beat) =>
      !pairedIds.has(beat.id) &&
      (!readIds.has(beat.id) || changedSinceShown(beat.id)),
  );
  return [...kept, ...added];
}

/**
 * 置き場の読み書き。実体は呼び手（初期 graph 側）から渡す。この遅延 module は値の import を持たない。
 * 戻す列は source "load" で入れる（通知を出さず、linear 側の未保存の印を付けない）。
 */
export type UnplacedBeatsAccess = {
  getBeats: (sceneId: string) => UnplacedBeat[];
  setBeats: (sceneId: string, beats: UnplacedBeat[], source: "load") => void;
};

export function restoreDraftBody(
  editor: Editor,
  binding: LoadedEditorBinding,
  key: DocumentKey,
  draft: NonNullable<ReturnType<typeof retainedDraftFor>>,
  shown: UnplacedBeat[],
  store: UnplacedBeatsAccess | null,
): LoadedEditorBinding {
  editor.commands.setContent(draft.prosemirror as JSONContent, {
    emitUpdate: false,
    errorOnInvalidContent: true,
  });
  // 場面の下書きは、本文と組になる置き場の列も退避の時点へ戻す。読んだ DB の列との差は残す。
  if (draft.base.beats && store) {
    store.setBeats(
      binding.id,
      mergeRestoredBeats(
        draft.base.beats.list,
        draft.base.beats.readDoc,
        shown,
        store.getBeats(binding.id),
      ),
      "load",
    );
  }
  return {
    ...binding,
    loadedVersion: draft.base.version,
    restoredFrom: { key, instanceId: draft.instanceId },
  };
}
