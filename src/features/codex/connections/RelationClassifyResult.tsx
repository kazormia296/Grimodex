import { matchesRelationName } from "../relationClassify/buildRelationClassifyList";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { listCodexRelations, type CodexRelationRow } from "../codexRelationApi";
import type { Outcome } from "../relationClassify/classifyRelations";
import { RelationCategoryEditor } from "./RelationCategoryEditor";

interface RelationClassifyResultProps {
  projectId: string;
  result: Extract<Outcome, { kind: "result" }>;
}

export function RelationClassifyResult({
  projectId,
  result,
}: RelationClassifyResultProps) {
  const { t } = useTranslation();
  const label = "codex.connections.classify.";
  const { done, skipped, pending, tried, groups } = result;
  type DisplayRow = Pick<CodexRelationRow, "category" | "categorySource">;
  const [rows, setRows] = useState(
    () =>
      new Map<string, DisplayRow>(
        groups.flatMap(({ ids, category }) =>
          ids.map((id) => [id, { category, categorySource: "ai" }] as const),
        ),
      ),
  );
  const [partial, setPartial] = useState<{
    done: number;
    count: number;
  } | null>(null);
  function onApplied(ids: string[], category: string | null, count: number) {
    setPartial(count ? { done: ids.length, count } : null);
    setRows((previous) => {
      const next = new Map(previous);
      for (const id of ids)
        next.set(id, {
          category,
          categorySource: category === null ? null : "human",
        });
      return next;
    });
  }
  const revision = useRef(0);
  const [failed, setFailed] = useState(false);
  const reload = async () => {
    const index = ++revision.current;
    const latest = await listCodexRelations(projectId);
    if (revision.current === index) {
      const names = new Map(
        groups.flatMap(({ ids, name }) => ids.map((id) => [id, name] as const)),
      );
      const next = new Map<string, DisplayRow>();
      for (const row of latest) {
        const name = names.get(row.id);
        if (name && matchesRelationName(row, name)) next.set(row.id, row);
      }
      setRows(next);
    }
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
      {partial && <p role="alert">{t(label + "partial", partial)}</p>}
      {failed && (
        <p role="alert" className="text-destructive">
          {t(label + "failed")}
        </p>
      )}
      {groups.length > 0 && (
        <ul className="divide-y divide-border">
          {groups.map(({ name, category, ids }) => {
            const current = new Map<
              string,
              {
                source: CodexRelationRow["categorySource"];
                category: string | null;
                editableIds: string[];
              }
            >();
            for (const id of ids) {
              const row = rows.get(id);
              if (!row) continue;
              const source = row.categorySource;
              const value = row.category;
              const key = JSON.stringify([source, value]);
              const group = current.get(key) ?? {
                source,
                category: value,
                editableIds: [] as string[],
              };
              if (source === "ai" && value === category)
                group.editableIds.push(id);
              current.set(key, group);
            }
            return (
              current.size > 0 && (
                <li key={name} className="py-2">
                  <bdi className="font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {name}
                  </bdi>
                  {[...current].map(([key, item]) => (
                    <RelationCategoryEditor
                      key={key}
                      projectId={projectId}
                      source={item.source}
                      category={item.category}
                      expected={{ name, category }}
                      onApplied={onApplied}
                      ids={item.editableIds}
                      onReload={reload}
                      onError={setFailed}
                    />
                  ))}
                </li>
              )
            );
          })}
        </ul>
      )}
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
