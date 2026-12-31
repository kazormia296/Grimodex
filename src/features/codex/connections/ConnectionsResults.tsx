import { useTranslation } from "react-i18next";
import type { SearchConnectionsResult } from "./searchConnections";

type Result =
  | SearchConnectionsResult
  | { readonly kind: "searching" }
  | { readonly kind: "read_error" };

interface RelationDetails {
  readonly label?: string | null;
  readonly relationType: string;
  readonly directionality: "directed" | "symmetric";
}

interface ConnectionsResultsProps {
  readonly result: Result;
  readonly entryNames: ReadonlyMap<string, string>;
  readonly relationDetails: ReadonlyMap<string, RelationDetails>;
  readonly excludedEntryIds: ReadonlySet<string>;
  readonly unverifiedEntryIds: ReadonlySet<string>;
}

export function ConnectionsResults({
  result,
  entryNames,
  relationDetails,
  excludedEntryIds,
  unverifiedEntryIds,
}: ConnectionsResultsProps) {
  const { t, i18n } = useTranslation();
  if (result.kind === "searching")
    return <p role="status">{t("codex.connections.searching")}</p>;
  if (result.kind === "read_error")
    return <p>{t("chat.relationPath.notice10")}</p>;
  if (result.kind === "endpoint_unavailable")
    return <p>{t("chat.relationPath.notice9")}</p>;
  if (result.kind === "not_connected")
    return (
      <div className="min-w-0 space-y-1">
        <p>{t("codex.connections.notConnected")}</p>
        <p className="text-xs text-muted-foreground">
          {t("codex.connections.notConnectedHint")}
        </p>
      </div>
    );
  if (result.kind === "filter_zero")
    return (
      <div>
        <p>{t("codex.connections.filterZero")}</p>
        <p>{t("codex.connections.filterZeroHint")}</p>
      </div>
    );
  if (result.kind === "no_path_within_limit")
    return (
      <p
        lang={i18n.language}
        className="min-w-0 break-words [&:lang(ja)]:text-balance [&:lang(ja)]:break-keep"
      >
        {t("codex.connections.tooFar", {
          min: 6,
          max: 5,
        })}
      </p>
    );

  const cutoff =
    result.kind === "cutoff_paths" || result.kind === "cutoff_expansions";
  const paths = result.paths;
  return (
    <section className="min-w-0 space-y-3">
      <div className="space-y-1">
        <h3 className="font-medium">
          {cutoff
            ? t("codex.connections.cutoffHeading")
            : t("codex.connections.listHeading")}
        </h3>
        {cutoff && (
          <p>
            {result.kind === "cutoff_paths"
              ? t("codex.connections.cutoffPaths", { limit: 20 })
              : t("codex.connections.cutoffExpansions")}
          </p>
        )}
        <p
          lang={i18n.language}
          className="break-words text-xs leading-5 text-muted-foreground [&:lang(ja)]:break-keep"
        >
          {t("codex.connections.depthNote", { max: 5 })}
        </p>
        {paths.length > 0 && (
          <p className="text-xs leading-5 text-muted-foreground">
            {t("codex.connections.arrowNote")}
          </p>
        )}
      </div>
      <ul className="min-w-0 space-y-2">
        {paths.map((path, pathIndex) => {
          const hasExcludedEntry = path.entryIds.some((id) =>
            excludedEntryIds.has(id),
          );
          const hasUnverifiedEntry = path.entryIds.some((id) =>
            unverifiedEntryIds.has(id),
          );
          return (
            <li
              key={`${path.entryIds.join("-")}-${pathIndex}`}
              className="min-w-0 space-y-2 break-words rounded-md border border-border p-3"
            >
              <p className="text-xs font-medium text-muted-foreground">
                {path.hops.length === 1
                  ? t("codex.connections.direct")
                  : t("codex.connections.between", {
                      count: path.hops.length - 1,
                    })}
              </p>
              <div className="min-w-0 text-sm leading-6">
                {path.entryIds.map((id, index) => (
                  <span key={`${id}-${index}`}>
                    {index > 0 &&
                      path.hops[index - 1].relations.map((relation) => {
                        const details = relationDetails.get(
                          relation.relationId,
                        );
                        const arrow =
                          details?.directionality === "symmetric"
                            ? "↔"
                            : relation.reversed
                              ? "←"
                              : "→";
                        const label =
                          details?.label?.trim() ||
                          details?.relationType ||
                          relation.relationId;
                        return (
                          <span
                            key={relation.relationId}
                            className="text-xs text-muted-foreground"
                          >
                            {t("codex.connections.link", { arrow, label })}
                          </span>
                        );
                      })}
                    <span className="font-medium">
                      {entryNames.get(id) ?? id}
                    </span>
                    {excludedEntryIds.has(id) && (
                      <span className="ml-1 whitespace-nowrap rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground">
                        {t("codex.connections.excludedTag")}
                      </span>
                    )}
                    {unverifiedEntryIds.has(id) && (
                      <span className="ml-1 whitespace-nowrap rounded bg-amber-500/15 px-1 py-0.5 text-xs text-amber-700 dark:text-amber-300">
                        {t("codex.connections.cannotVerifyTag")}
                      </span>
                    )}
                  </span>
                ))}
              </div>
              {hasExcludedEntry && (
                <p className="border-t border-border pt-2 text-xs leading-5 text-muted-foreground">
                  {t("chat.relationPath.notice8")}
                </p>
              )}
              {hasUnverifiedEntry && (
                <p className="border-t border-border pt-2 text-xs leading-5 text-amber-700 dark:text-amber-300">
                  {t("codex.connections.cannotVerifyNotice")}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
