import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";
import { getRun } from "@/application/narrative-extraction/runRepository";
import { narrativeExtractionListResumableRuns } from "@/application/narrative-extraction/nativeApi";
import { reopenD4PlotReview } from "@/application/narrative-extraction/d4PlotReviewSave";
import { PlotReviewScope } from "./PlotReviewScope";
import { SavedPlotReview } from "./SavedPlotReview";

export type Review = Awaited<ReturnType<typeof reopenD4PlotReview>>;

function sessionFor(projectId: string) {
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const project = getProjectRevision();
  const workspace = getWorkspaceBindingRevision();
  const current = () =>
    authority.workspacePath !== null &&
    isCurrentMutationAuthority(authority) &&
    project === getProjectRevision() &&
    workspace === getWorkspaceBindingRevision();
  return { projectId, authority, current };
}
export type Session = ReturnType<typeof sessionFor>;

async function previousReview({ projectId, current }: Session) {
  const surfacePathId = "d4.review";
  const limit = 100;
  const runs = await narrativeExtractionListResumableRuns({
    projectId,
    surfacePathId,
    limit,
  });
  for (const summary of runs) {
    if (!current()) return;
    if (
      summary.status !== "completed" ||
      summary.projectId !== projectId ||
      summary.surfacePathId !== surfacePathId
    )
      continue;
    const { runId } = summary;
    const { run } = await getRun(runId, projectId);
    if (!current()) return;
    if (run.specJson.domain !== "plot-thread") continue;
    const review = await reopenD4PlotReview({ projectId, runId });
    if (review.proposals.length || review.unreadable.length) return review;
  }
  // 伏線も同じ一覧に入る。上限まで読んだ場合は、続きが無いと断定しない。
  if (runs.length === limit) throw new Error("NEX_D4_REVIEW_INCOMPLETE");
}

export function PlotReviewSession({
  projectId,
  close,
}: {
  projectId: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [session] = useState(() => sessionFor(projectId));
  const [saved, setSaved] = useState<Review>();
  const [page, setPage] = useState<
    "loading" | "failed" | "previous" | "scope" | "review"
  >("loading");
  useEffect(() => {
    let active = true;
    if (!session.current()) return;
    void previousReview(session).then(
      (review) => {
        if (!active || !session.current()) return;
        setSaved(review);
        setPage(review ? "previous" : "scope");
      },
      () => {
        if (active && session.current()) setPage("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [session]);

  if (page === "loading") return <div aria-busy />;
  if (page === "failed")
    return <p role="alert">{t("narrativeMaintenance.inbox.failed")}</p>;
  if (page === "scope" || !saved)
    return <PlotReviewScope projectId={projectId} />;
  if (page === "previous")
    return (
      <fieldset className="space-y-2 rounded border p-3">
        <legend>{t("plotThread.reviewExtract.previous")}</legend>
        <p>{t("plotThread.reviewExtract.resumeQuestion")}</p>
        <div className="flex gap-2">
          <button
            type="button"
            className="rounded bg-primary px-3 py-1 text-primary-foreground"
            onClick={() => setPage("review")}
          >
            {t("plotThread.reviewExtract.resume")}
          </button>
          <button
            type="button"
            className="rounded border px-3 py-1"
            onClick={() => setPage("scope")}
          >
            {t("plotThread.reviewExtract.new")}
          </button>
        </div>
      </fieldset>
    );
  return <SavedPlotReview session={session} review={saved} close={close} />;
}
