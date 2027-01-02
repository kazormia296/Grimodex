import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  collectPlotReviewMaterial,
  type PlotReviewScope as Scope,
} from "@/application/narrative-extraction/plotReviewMaterial";
import { useTreeStore } from "@/features/tree/treeStore";

type Mode = "chapter" | "chapters" | "project";
type Estimate = { scenes: number; totalChars: number };
type Result = {
  estimate?: Estimate;
  warning?: "tooLarge" | "status.changed" | "dropped.sceneUnavailable";
};

async function estimateScope(projectId: string, scope: Scope): Promise<Result> {
  const result = await collectPlotReviewMaterial({
    projectId,
    scope,
    capsMaxOutputTokens: undefined,
  });
  if (result.ok) return { estimate: result.estimate };
  switch (result.reason) {
    case "over-estimate":
      return { warning: "tooLarge", estimate: result.estimate };
    case "scope-too-large":
      return { warning: "tooLarge" };
    case "no-scenes":
      return { estimate: { scenes: 0, totalChars: 0 } };
    case "changed":
      return { warning: "status.changed" };
    default:
      return { warning: "dropped.sceneUnavailable" };
  }
}

export function PlotReviewScope({ projectId }: { projectId: string }) {
  const { t, i18n } = useTranslation();
  const nodes = useTreeStore((state) => state.nodes);
  const folders = nodes.filter((node) => node.nodeType === "folder");
  const [mode, setMode] = useState<Mode>("chapter");
  const [ids, setIds] = useState<string[]>([]);
  const [{ estimate, warning }, setResult] = useState<Result>({});
  useEffect(() => {
    let active = true;
    const [first, ...rest] = ids;
    if (mode !== "project" && !first) return;
    const scope: Scope =
      mode === "project"
        ? { kind: "project" }
        : { kind: "chapters", folderIds: [first, ...rest] };
    void estimateScope(projectId, scope).then(
      (result) => {
        if (active) setResult(result);
      },
      () => {
        if (active) setResult({ warning: "dropped.sceneUnavailable" });
      },
    );
    return () => {
      active = false;
    };
  }, [projectId, mode, ids]);

  function select(next: Mode, selection: string[]) {
    setMode(next);
    setIds(selection);
    setResult({});
  }

  return (
    <fieldset className="space-y-3 rounded border p-3">
      <legend>{t("plotThread.reviewExtract.scope")}</legend>
      <div className="flex flex-wrap gap-3">
        {(["chapter", "chapters", "project"] as const).map((value) => (
          <label key={value} className="flex items-center gap-1">
            <input
              type="radio"
              name="plot-review-scope"
              checked={mode === value}
              onChange={() =>
                select(value, value === "chapter" ? ids.slice(0, 1) : ids)
              }
            />
            {t(`plotThread.reviewExtract.${value}`)}
          </label>
        ))}
      </div>
      {mode === "chapter" && (
        <select
          className="w-full rounded border bg-background p-1"
          aria-label={t("plotThread.reviewExtract.scope")}
          value={ids[0] ?? ""}
          onChange={(e) => select(mode, [e.target.value])}
        >
          <option disabled value="">
            {t("plotThread.reviewExtract.chapter")}
          </option>
          {folders.map(({ id, title }) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
      )}
      {mode === "chapters" && (
        <div className="max-h-40 overflow-auto">
          {folders.map(({ id, title }) => (
            <label key={id} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={ids.includes(id)}
                onChange={(e) =>
                  select(
                    mode,
                    e.target.checked
                      ? [...ids, id]
                      : ids.filter((other) => other !== id),
                  )
                }
              />
              {title}
            </label>
          ))}
        </div>
      )}
      <div aria-live="polite">
        {estimate && (
          <p>
            {t("plotThread.reviewExtract.estimate", {
              scenes: estimate.scenes,
              chars: estimate.totalChars.toLocaleString(i18n.language),
            })}
          </p>
        )}
        {warning && <p>{t(`plotThread.reviewExtract.${warning}`)}</p>}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("plotThread.reviewExtract.notice")}
      </p>
      <button
        type="button"
        disabled
        className="rounded border px-3 py-1 opacity-50"
      >
        {t("plotThread.extract.button")}
      </button>
    </fieldset>
  );
}
