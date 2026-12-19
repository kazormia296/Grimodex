import { useTranslation } from "react-i18next";
import { findMountedDraft } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { useGridBeatConflicts } from "./gridBeatMutationQueue";

export default function BeatDraftConflict() {
  const { t } = useTranslation();
  const conflicts = useGridBeatConflicts();
  return (
    <div className="absolute bottom-3 right-3 z-50 grid max-h-[80%] w-96 max-w-[calc(100%-1.5rem)] gap-2 overflow-y-auto">
      {[...conflicts].map(([draft, generation]) => {
        const participant = findMountedDraft(draft.identity, generation);
        const copy = participant?.recovery?.();
        if (
          !participant ||
          !copy ||
          typeof copy !== "object" ||
          !("text" in copy) ||
          typeof copy.text !== "string"
        )
          return null;
        const current = () =>
          useGridBeatConflicts.getState().get(draft) === generation &&
          findMountedDraft(draft.identity, generation) === participant;
        return (
          <aside
            key={draft.identity}
            className="rounded-lg border bg-card p-3 text-sm text-card-foreground shadow-lg"
          >
            <p role="alert">{t("grid.beatDraftConflict.message")}</p>
            <pre className="my-2 max-h-40 select-text overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-sans">
              {copy.text}
            </pre>
            {/* ボタンへのフォーカス移動で欄の blur 保存を先に走らせない。 */}
            <div
              className="flex flex-wrap gap-2"
              onPointerDown={(event) => event.preventDefault()}
            >
              <button
                type="button"
                className="rounded bg-primary px-2 py-1 text-primary-foreground"
                onClick={() => {
                  if (current()) void participant.flush().catch(() => {});
                }}
              >
                {t("grid.beatDraftConflict.retry")}
              </button>
              <button
                type="button"
                className="rounded border px-2 py-1"
                onClick={() => {
                  if (current()) participant.discard?.();
                }}
              >
                {t("grid.beatDraftConflict.discard")}
              </button>
            </div>
          </aside>
        );
      })}
    </div>
  );
}
