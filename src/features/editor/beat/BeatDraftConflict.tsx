import { useId } from "react";
import { useTranslation } from "react-i18next";
import { findMountedDraft } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { useGridBeatConflicts } from "./gridBeatMutationQueue";

// 拒否の通知は右下に出る（幅 356 px、右と下の余白 24 px）。解決欄は左下に置き、
// 幅は通知の左端より内側に収める（400 px を空ける）。
export default function BeatDraftConflict() {
  const { t } = useTranslation();
  const conflicts = useGridBeatConflicts();
  const panelId = useId();
  return (
    <div className="absolute bottom-3 left-3 z-50 grid max-h-[80%] w-96 max-w-[calc(100%-400px)] gap-2 overflow-y-auto">
      {[...conflicts].map(([draft, generation], index) => {
        const labelId = `${panelId}-${index}`;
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
            key={`${draft.identity}:${generation}`}
            aria-labelledby={labelId}
            className="rounded-lg border bg-card p-3 text-sm text-card-foreground shadow-lg"
          >
            <p id={labelId} role="alert">
              {t("grid.beatDraftConflict.message")}
            </p>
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
