import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listCodexRelations, type CodexRelationRow } from "../codexRelationApi";
import { useCodexStore } from "../codexStore";
import { matchesRelationName } from "../relationClassify/buildRelationClassifyList";
import type { Outcome } from "../relationClassify/classifyRelations";
import { RelationCategoryEditor } from "./RelationCategoryEditor";

interface RelationClassifyResultProps {
  projectId: string;
  result: Extract<Outcome, { kind: "result" }>;
}

type DisplayRow = Pick<CodexRelationRow, "category" | "categorySource">;

export function RelationClassifyResult({
  projectId,
  result,
}: RelationClassifyResultProps) {
  const { t } = useTranslation();
  const label = "codex.connections.classify.";
  const { done, skipped, pending, tried, groups } = result;
  const prefix = useId();
  const targets = useCodexStore((state) => state.completionTargets);
  const names = useMemo(
    () => new Map(targets.map(({ id, name }) => [id, name])),
    [targets],
  );
  const resolveName = (id: string) => names.get(id) ?? id.slice(0, 8);
  const [rows, setRows] = useState(
    () =>
      new Map<string, DisplayRow>(
        groups.flatMap(({ relations, category }) =>
          relations.map(
            ({ id }) => [id, { category, categorySource: "ai" }] as const,
          ),
        ),
      ),
  );
  function onApplied(id: string, category: string | null) {
    setRows((previous) =>
      new Map(previous).set(id, {
        category,
        categorySource: category === null ? null : "human",
      }),
    );
  }
  const revision = useRef(0);
  const [failed, setFailed] = useState(false);
  const reload = async () => {
    const index = ++revision.current;
    const latest = await listCodexRelations(projectId);
    if (revision.current !== index) return;
    const byId = new Map(latest.map((row) => [row.id, row]));
    const next = new Map<string, DisplayRow>();
    for (const { name, relations } of groups) {
      for (const { id } of relations) {
        const row = byId.get(id);
        if (row && matchesRelationName(row, name)) next.set(id, row);
      }
    }
    setRows(next);
    return latest;
  };

  return (
    <div className="min-h-0 space-y-3 overflow-y-auto p-1">
      <div role="status" className="space-y-1">
        {pending > 0 ? (
          <h3>{t(label + "partial", { count: pending, done })}</h3>
        ) : done > 0 ? (
          <h3>{t(label + "done", { count: done })}</h3>
        ) : skipped > 0 ? (
          <p>{t(label + "skipped", { count: skipped })}</p>
        ) : (
          <p>{t(label + "noMatch")}</p>
        )}
        {done > 0 && skipped > 0 && (
          <p>{t(label + "skipped", { count: skipped })}</p>
        )}
      </div>
      {failed && (
        <p role="alert" className="text-destructive">
          {t(label + "failed")}
        </p>
      )}
      {groups.map(({ name, category, relations }) => {
        if (!relations.some(({ id }) => rows.has(id))) return null;
        return (
          <section key={name}>
            <h3 className="font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">
              <bdi>{name}</bdi>
            </h3>
            <ul className="divide-y divide-border">
              {relations.map(
                ({ id, fromCodexId, toCodexId, directionality }) => {
                  const row = rows.get(id);
                  if (!row) return null;
                  const editable =
                    row.categorySource === "ai" && row.category === category;
                  const description = `${prefix}-${id}`;
                  return (
                    <li key={id} className="py-2">
                      <p id={description} className="[overflow-wrap:anywhere]">
                        <bdi>{resolveName(fromCodexId)}</bdi>
                        {directionality === "symmetric" ? " ↔ " : " → "}
                        <bdi>{resolveName(toCodexId)}</bdi>
                      </p>
                      <RelationCategoryEditor
                        key={editable ? "edit" : "view"}
                        projectId={projectId}
                        id={id}
                        name={name}
                        source={row.categorySource}
                        category={row.category}
                        editable={editable}
                        describedBy={description}
                        onApplied={(value) => onApplied(id, value)}
                        onReload={reload}
                        onError={setFailed}
                      />
                    </li>
                  );
                },
              )}
            </ul>
          </section>
        );
      })}
      {tried.length > 0 && (
        <section>
          <h3 className="font-medium">{t(label + "ungrouped")}</h3>
          <ul className="space-y-1">
            {tried.map((name) => (
              <li key={name}>
                <bdi className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {name}
                </bdi>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
