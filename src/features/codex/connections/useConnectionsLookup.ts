import { useEffect, useMemo, useRef, useState } from "react";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import { listCodexRelations } from "../codexRelationApi";
import { subscribeCodexRelationsChanged } from "../codexRelationEvents";
import {
  listCodexMatchTargets,
  type CodexEntry,
  type CodexMatchRow,
} from "../api";
import { useCodexStore } from "../codexStore";
import { resolveConnectionsHiddenEntryIds } from "./connectionsChatBridge";
import { readRelationRecordIds } from "./readRelationRecordIds";
import {
  searchConnections,
  type SearchConnectionsFilter,
  type SearchConnectionsResult,
} from "./searchConnections";

export type ConnectionsDialogResult =
  | SearchConnectionsResult
  | { readonly kind: "searching" }
  | { readonly kind: "read_error" };

export interface RelationDetails {
  readonly label?: string | null;
  readonly relationType: string;
  readonly directionality: "directed" | "symmetric";
}

function useProjectTargets(projectId: string, open: boolean) {
  const targets = useCodexStore((s) => s.completionTargets);
  const confirmed = useCodexStore(
    (s) => s.completionTargetsProjectId === projectId,
  );
  const [last, setLast] = useState<{
    projectId: string;
    rows?: CodexMatchRow[];
  }>();
  const confirmedRows = useRef<{
    projectId: string;
    rows: CodexMatchRow[];
  } | null>(null);

  useEffect(() => {
    if (!open) {
      confirmedRows.current = null;
      setLast(undefined);
      return;
    }
    if (confirmed) {
      confirmedRows.current = { projectId, rows: targets };
      setLast(confirmedRows.current);
      return;
    }
    // 一覧の読込開始だけでは、直前に確定した配列を読み直さない。
    if (
      confirmedRows.current?.projectId === projectId &&
      confirmedRows.current.rows === targets
    )
      return;
    confirmedRows.current = null;
    setLast((prev) => (prev?.rows ? prev : undefined));
    let active = true;
    void listCodexMatchTargets(projectId).then(
      (rows) => {
        if (active) setLast({ projectId, rows });
      },
      () => {
        if (active)
          setLast((prev) =>
            prev?.projectId === projectId && prev.rows ? prev : { projectId },
          );
      },
    );
    return () => {
      active = false;
    };
  }, [open, projectId, targets, confirmed]);

  const previous = last?.projectId === projectId ? last : undefined;
  const rows = confirmed ? targets : previous?.rows;
  const entries = useMemo(
    () => rows?.map((row) => ({ ...row, projectId })) ?? [],
    [rows, projectId],
  );
  return { entries, confirmed, pending: !rows, failed: !rows && !!previous };
}

function excludedBySetting({ contextMode }: CodexMatchRow) {
  return contextMode != null && isCodexContextModeHiddenFromAi(contextMode);
}

export function useConnectionsLookup({
  entry,
  query,
  open,
  other,
  setOther,
  onOpenChange,
}: {
  entry: CodexEntry;
  query: string;
  open: boolean;
  other: CodexMatchRow | null;
  setOther: (entry: CodexMatchRow | null) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { entries, confirmed, pending, failed } = useProjectTargets(
    entry.projectId,
    open,
  );
  const [result, setResult] = useState<ConnectionsDialogResult | null>(null);
  // 候補と結果は別々に確かめるので、遅れた返答が互いを上書きしないよう分ける。
  const [candidateExcludedEntryIds, setCandidateExcludedEntryIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const [resultExcludedEntryIds, setResultExcludedEntryIds] = useState<
    ReadonlySet<string>
  >(new Set());
  // 除外の確認に失敗し、AI に渡せるか分からない項目。設定で除外の項目は含めない。
  const [candidateUnverifiedEntryIds, setCandidateUnverifiedEntryIds] =
    useState<ReadonlySet<string>>(new Set());
  const [resultUnverifiedEntryIds, setResultUnverifiedEntryIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const [relationDetails, setRelationDetails] = useState<
    ReadonlyMap<string, RelationDetails>
  >(new Map());
  const [selection, setSelection] = useState<
    Omit<SearchConnectionsFilter, "evidenceRelationIds">
  >({});
  const [filters, setFilters] = useState<{
    labels: string[];
    categories: string[];
    recorded?: ReadonlySet<string>;
    result: SearchConnectionsResult;
  }>();
  const requestRef = useRef(0);
  const trimmed = query.trim();
  const candidates = useMemo(
    () =>
      trimmed
        ? entries
            .filter((item) => item.id !== entry.id)
            .filter((item) =>
              item.name.toLowerCase().includes(trimmed.toLowerCase()),
            )
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 8)
        : [],
    [trimmed, entries, entry.id],
  );

  useEffect(() => {
    const ids = candidates.map(({ id }) => id);
    const fallback = new Set(
      candidates.filter(excludedBySetting).map(({ id }) => id),
    );
    setCandidateExcludedEntryIds(fallback);
    setCandidateUnverifiedEntryIds(new Set());
    let current = true;
    void resolveConnectionsHiddenEntryIds(entry.projectId, ids)
      .then((hidden) => {
        if (current) setCandidateExcludedEntryIds(hidden);
      })
      .catch(() => {
        if (!current) return;
        setCandidateExcludedEntryIds(fallback);
        setCandidateUnverifiedEntryIds(
          new Set(ids.filter((id) => !fallback.has(id))),
        );
      });
    return () => {
      current = false;
    };
  }, [candidates, entry.projectId]);

  useEffect(() => {
    if (!other || !open) {
      if (!open) setResult(null);
      return;
    }
    const selected = entries.find((item) => item.id === other.id);
    if (!selected) {
      if (!confirmed) return;
      setOther(null);
      setResult(null);
      onOpenChange(false);
      return;
    }
    if (selected !== other) setOther(selected);
  }, [entries, confirmed, open, other, onOpenChange, setOther]);

  useEffect(() => {
    if (!open) setSelection({});
  }, [open]);

  const otherId = other?.id;
  useEffect(() => {
    if (!otherId || !open) {
      setFilters(undefined);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      if (timer !== undefined) clearTimeout(timer);
      const request = ++requestRef.current;
      setResult({ kind: "searching" });
      timer = setTimeout(() => {
        void (async () => {
          try {
            const [relations, recordIds] = await Promise.all([
              listCodexRelations(entry.projectId),
              // 読めなかった場合と、記録が 1 件もない場合を区別する。
              readRelationRecordIds(entry.projectId).catch(() => undefined),
            ]);
            const recorded = recordIds && new Set(recordIds);
            if (
              relations.some(
                (row) =>
                  row.directionality !== "directed" &&
                  row.directionality !== "symmetric",
              )
            )
              throw new Error("Invalid directionality");
            const validRelations = relations.map((row) => ({
              ...row,
              directionality: row.directionality as "directed" | "symmetric",
            }));
            const labels = new Set<string>();
            const categories = new Set<string>();
            for (const { label, category } of validRelations) {
              const name = label?.trim();
              if (name) labels.add(name);
              if (category != null) categories.add(category);
            }
            const filter: SearchConnectionsFilter = {
              ...selection,
              names: selection.names?.filter((name) => labels.has(name)),
              evidenceRelationIds: recorded,
              evidence: recorded && selection.evidence,
              categories: categories.size
                ? selection.categories?.filter(
                    (name) => name === null || categories.has(name),
                  )
                : undefined,
            };
            const found = searchConnections({
              relations: validRelations,
              entries,
              projectId: entry.projectId,
              startId: entry.id,
              endId: otherId,
              filter,
            });
            const ids =
              found.kind === "list" ||
              found.kind === "cutoff_paths" ||
              found.kind === "cutoff_expansions"
                ? [...new Set(found.paths.flatMap((path) => path.entryIds))]
                : [];
            let hidden: ReadonlySet<string>;
            let unverified: ReadonlySet<string> = new Set();
            try {
              hidden = await resolveConnectionsHiddenEntryIds(
                entry.projectId,
                ids,
              );
            } catch {
              hidden = new Set(
                entries
                  .filter(
                    (item) => ids.includes(item.id) && excludedBySetting(item),
                  )
                  .map(({ id }) => id),
              );
              unverified = new Set(ids.filter((id) => !hidden.has(id)));
            }
            if (active && requestRef.current === request) {
              setRelationDetails(
                new Map(validRelations.map((row) => [row.id, row])),
              );
              setResultExcludedEntryIds(hidden);
              setResultUnverifiedEntryIds(unverified);
              if (
                filter.names?.length !== selection.names?.length ||
                (filter.categories?.length ?? 0) !==
                  (selection.categories?.length ?? 0)
              )
                setSelection({
                  ...selection,
                  names: filter.names,
                  categories: filter.categories,
                });
              setFilters({
                labels: [...labels].sort(),
                categories: [...categories].sort(),
                recorded,
                result: found,
              });
              setResult(found);
            }
          } catch {
            if (active && requestRef.current === request) {
              setFilters(undefined);
              setResult({ kind: "read_error" });
            }
          }
        })();
      }, 0);
    };
    read();
    const unsubscribe = subscribeCodexRelationsChanged(entry.projectId, read);
    return () => {
      active = false;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    };
  }, [
    entries,
    entry.id,
    entry.projectId,
    otherId,
    open,
    selection,
    requestRef,
  ]);

  return {
    entries,
    pending,
    failed,
    candidates,
    result,
    candidateExcludedEntryIds,
    resultExcludedEntryIds,
    candidateUnverifiedEntryIds,
    resultUnverifiedEntryIds,
    relationDetails,
    filter: filters && {
      result: filters.result,
      labels: filters.labels,
      categories: filters.categories,
      // 記録を読めなくても選択は保持し、解除の時だけ全欄を空にする。
      value: { ...selection, evidenceRelationIds: filters.recorded },
      onChange: ({
        names,
        directions,
        kinds,
        evidence,
        categories,
      }: SearchConnectionsFilter) =>
        setSelection({ names, directions, kinds, evidence, categories }),
    },
  };
}
