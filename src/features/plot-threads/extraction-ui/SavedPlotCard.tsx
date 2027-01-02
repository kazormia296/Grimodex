import { useTranslation } from "react-i18next";
import type { Review, Session } from "./PlotReviewSession";
import { usePlotCandidate } from "./usePlotCandidate";

export interface CandidateProps {
  session: Session;
  proposal: Review["proposals"][number];
  runId: string;
  proposalSetId: string;
}

interface Props extends CandidateProps {
  index: number;
  openScene: (sceneId: string) => void;
  note?: string;
}

const button =
  "rounded border px-3 py-1 hover:bg-accent disabled:opacity-50 aria-pressed:bg-primary aria-pressed:text-primary-foreground";

export function SavedPlotCard(props: Props) {
  const { t } = useTranslation();
  const { proposal, note, index, openScene } = props;
  const { thread, markers, blocked } = proposal.payloadJson;
  const action = usePlotCandidate(props);
  if (
    !thread ||
    typeof thread !== "object" ||
    !("name" in thread) ||
    typeof thread.name !== "string" ||
    !("binding" in thread) ||
    !thread.binding ||
    typeof thread.binding !== "object" ||
    !("kind" in thread.binding) ||
    !Array.isArray(markers) ||
    !markers.length
  ) {
    return (
      <p role="alert">
        {t("narrativeMaintenance.unreadableProposal.reasons.payload")}
      </p>
    );
  }
  const { name, binding } = thread;
  const { busy, status, confirming, applied, undone, error } = action;
  const stale = proposal.freshness !== "fresh" || action.stale;
  const existing = binding.kind !== "create-new" || blocked !== false;
  const scenes = new Map(
    proposal.quotes.map(({ sceneId, sceneTitle }) => [sceneId, sceneTitle]),
  );
  return (
    <fieldset
      className="space-y-2 rounded border p-3 [overflow-wrap:anywhere]"
      disabled={busy}
    >
      <legend className="font-medium">
        {t("plotThread.reviewExtract.candidate", { n: index + 1 })}
      </legend>
      <p>{t("plotThread.reviewExtract.name", { name })}</p>
      {proposal.quotes.map(({ evidenceRef, quote, sceneTitle }) => (
        <blockquote
          className="whitespace-pre-wrap border-s-2 ps-2"
          key={evidenceRef}
          title={sceneTitle ?? undefined}
        >
          {t("plotThread.reviewExtract.quote", { quote })}
        </blockquote>
      ))}
      {confirming && action.sameName && (
        <p>{t("plotThread.reviewExtract.similar", { name })}</p>
      )}
      {note && <p>{t("plotThread.reviewExtract.reason", { reason: note })}</p>}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          aria-pressed={status === "approved"}
          disabled={
            !!proposal.application ||
            applied ||
            stale ||
            confirming ||
            status === "approved"
          }
          onClick={() => action.decide("approved")}
        >
          {t("plotThread.reviewExtract.accept")}
        </button>
        <button
          type="button"
          className={button}
          aria-pressed={status === "rejected"}
          disabled={
            !!proposal.application ||
            applied ||
            confirming ||
            status === "rejected"
          }
          onClick={() => action.decide("rejected")}
        >
          {t("plotThread.reviewExtract.reject")}
        </button>
        {[...scenes].map(([id, title]) => (
          <button
            key={id}
            type="button"
            className={button}
            title={title ?? undefined}
            disabled={title === null}
            onClick={() => openScene(id)}
          >
            {t("plotThread.reviewExtract.openScene")}
          </button>
        ))}
      </div>
      {undone ? (
        <p role="status">{t("plotThread.reviewExtract.undone")}</p>
      ) : applied ? (
        <>
          <p role="status">
            {t("plotThread.reviewExtract.applied", { n: markers.length })}
          </p>
          {action.undo && (
            <button type="button" className={button} onClick={action.undo}>
              {t("plotThread.reviewExtract.undo")}
            </button>
          )}
        </>
      ) : stale || existing ? (
        <p>
          {t(
            stale
              ? "plotThread.reviewExtract.stale"
              : "plotThread.reviewExtract.existing",
          )}
        </p>
      ) : (
        status === "approved" && (
          <>
            {confirming && <p>{t("plotThread.reviewExtract.confirm")}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => action.apply(name)}
              >
                {t("plotThread.reviewExtract.apply")}
              </button>
              {confirming && (
                <button
                  type="button"
                  className={button}
                  onClick={action.cancel}
                >
                  {t("plotThread.reviewExtract.cancel")}
                </button>
              )}
            </div>
          </>
        )
      )}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
