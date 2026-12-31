import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RelationPathHop } from "../../../../electron/shared/codexRelationPaths";
import type {
  ConnectionsDialogResult,
  RelationDetails,
} from "./useConnectionsLookup";

interface ConnectionsResultsProps {
  readonly result: ConnectionsDialogResult;
  readonly evidenceRelationIds?: ReadonlySet<string>;
  readonly entryNames: ReadonlyMap<string, string>;
  readonly relationDetails: ReadonlyMap<string, RelationDetails>;
  readonly excludedEntryIds: ReadonlySet<string>;
  readonly unverifiedEntryIds: ReadonlySet<string>;
}

export function ConnectionsResults({
  result,
  entryNames,
  relationDetails,
  evidenceRelationIds,
  excludedEntryIds,
  unverifiedEntryIds,
}: ConnectionsResultsProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState<number[]>([]);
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

  const link = (relation: RelationPathHop["relations"][number]) => {
    const { relationId, reversed } = relation;
    const details = relationDetails.get(relationId);
    const arrow =
      details?.directionality === "symmetric" ? "↔" : reversed ? "←" : "→";
    const label = details?.label?.trim() || details?.relationType || relationId;
    return (
      <span key={relationId} className="text-xs text-muted-foreground">
        {t("codex.connections.link", { arrow, label })}
      </span>
    );
  };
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
          const showEvidence = expanded.includes(pathIndex);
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
                {evidenceRelationIds && (
                  <button
                    type="button"
                    className="ml-4 text-foreground underline"
                    aria-expanded={showEvidence}
                    onClick={() =>
                      setExpanded(
                        showEvidence
                          ? expanded.filter((index) => index !== pathIndex)
                          : [...expanded, pathIndex],
                      )
                    }
                  >
                    {showEvidence
                      ? t("codex.connections.hideEvidence")
                      : t("codex.connections.showEvidence")}
                  </button>
                )}
              </p>
              <div className="min-w-0 text-sm leading-6">
                {path.entryIds.map((id, index) => (
                  <span key={`${id}-${index}`}>
                    {index > 0 && path.hops[index - 1].relations.map(link)}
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
              {evidenceRelationIds && showEvidence && (
                <div className="space-y-2 border-l-2 border-border pl-3">
                  {path.hops.map(({ fromId, toId, relations }) =>
                    relations.map((relation) => (
                      <div key={relation.relationId}>
                        <p className="text-sm font-medium">
                          {entryNames.get(fromId) ?? fromId}
                          {link(relation)}
                          {entryNames.get(toId) ?? toId}
                        </p>
                        <p className="text-xs leading-5 text-muted-foreground">
                          {evidenceRelationIds.has(relation.relationId)
                            ? t("codex.connections.evidenceRecorded")
                            : t("codex.connections.evidenceUnrecorded")}
                        </p>
                      </div>
                    )),
                  )}
                </div>
              )}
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
