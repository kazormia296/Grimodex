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
}

export function ConnectionsResults({
  result,
  entryNames,
  relationDetails,
  excludedEntryIds,
}: ConnectionsResultsProps) {
  const { t } = useTranslation();
  if (result.kind === "searching")
    return <p role="status">{t("codex.connections.searching")}</p>;
  if (result.kind === "read_error")
    return <p>{t("chat.relationPath.notice10")}</p>;
  if (result.kind === "endpoint_unavailable")
    return <p>{t("chat.relationPath.notice9")}</p>;
  if (result.kind === "not_connected")
    return (
      <div>
        <p>{t("codex.connections.notConnected")}</p>
        <p>{t("codex.connections.notConnectedHint")}</p>
      </div>
    );
  if (result.kind === "filter_zero") return null;
  if (result.kind === "no_path_within_limit")
    return (
      <p>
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
    <section className="min-w-0">
      {cutoff ? (
        <>
          <h3>{t("codex.connections.cutoffHeading")}</h3>
          <p>
            {result.kind === "cutoff_paths"
              ? t("codex.connections.cutoffPaths", { limit: 20 })
              : t("codex.connections.cutoffExpansions")}
          </p>
        </>
      ) : (
        <h3>{t("codex.connections.listHeading")}</h3>
      )}
      <p>{t("codex.connections.depthNote", { max: 5 })}</p>
      {paths.length > 0 && <p>{t("codex.connections.arrowNote")}</p>}
      <ul className="min-w-0 space-y-2">
        {paths.map((path, pathIndex) => {
          const hasExcludedEntry = path.entryIds.some((id) =>
            excludedEntryIds.has(id),
          );
          return (
            <li
              key={`${path.entryIds.join("-")}-${pathIndex}`}
              className="min-w-0 break-words"
            >
              <p>
                {path.hops.length === 1
                  ? t("codex.connections.direct")
                  : t("codex.connections.between", {
                      count: path.hops.length - 1,
                    })}
              </p>
              <div className="min-w-0 break-words">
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
                          <span key={relation.relationId} className="break-all">
                            {t("codex.connections.link", { arrow, label })}
                          </span>
                        );
                      })}
                    <span className="break-all">
                      {entryNames.get(id) ?? id}
                    </span>
                    {excludedEntryIds.has(id) && (
                      <span className="ml-1 shrink-0">
                        {t("codex.connections.excludedTag")}
                      </span>
                    )}
                  </span>
                ))}
              </div>
              {hasExcludedEntry && <p>{t("chat.relationPath.notice8")}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
