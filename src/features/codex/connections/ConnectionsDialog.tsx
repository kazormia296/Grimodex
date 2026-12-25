import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import { useCodexStore } from "../codexStore";
import { listCodexRelations } from "../codexRelationApi";
import { subscribeCodexRelationsChanged } from "../codexRelationEvents";
import type { CodexEntry } from "../api";
import { ensureConnectionsTranslations } from "./connectionsTranslations";
import { resolveConnectionsHiddenEntryIds } from "./connectionsChatBridge";
import {
  searchConnections,
  type SearchConnectionsResult,
} from "./searchConnections";
import { ConnectionsResults } from "./ConnectionsResults";

ensureConnectionsTranslations();

interface ConnectionsDialogProps {
  entry: CodexEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

type DialogResult =
  | SearchConnectionsResult
  | { readonly kind: "searching" }
  | { readonly kind: "read_error" };

export function ConnectionsDialog({
  entry,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: ConnectionsDialogProps) {
  const { t } = useTranslation();
  const entries = useCodexStore((s) => s.entries);
  const types = useCodexStore((s) => s.types);
  const [query, setQuery] = useState("");
  const [other, setOther] = useState<CodexEntry | null>(null);
  const [result, setResult] = useState<DialogResult | null>(null);
  const [excludedEntryIds, setExcludedEntryIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [relationDetails, setRelationDetails] = useState<
    ReadonlyMap<
      string,
      {
        label?: string | null;
        relationType: string;
        directionality: "directed" | "symmetric";
      }
    >
  >(new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef(0);
  const originRef = useRef({ id: entry.id, projectId: entry.projectId });

  useEffect(() => {
    if (
      originRef.current.id !== entry.id ||
      originRef.current.projectId !== entry.projectId
    ) {
      originRef.current = { id: entry.id, projectId: entry.projectId };
      setOther(null);
      setResult(null);
      onOpenChange(false);
    }
  }, [entry.id, entry.projectId, onOpenChange]);
  useEffect(() => {
    if (!open) {
      setOther(null);
      setQuery("");
      setResult(null);
    }
  }, [open]);
  useEffect(() => {
    if (!other) inputRef.current?.focus();
  }, [other]);

  const trimmed = query.trim();
  const candidates = useMemo(
    () =>
      trimmed
        ? entries
            .filter(
              (item) =>
                item.projectId === entry.projectId && item.id !== entry.id,
            )
            .filter((item) =>
              item.name.toLowerCase().includes(trimmed.toLowerCase()),
            )
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 8)
        : [],
    [trimmed, entries, entry.id, entry.projectId],
  );

  useEffect(() => {
    const ids = candidates.map(({ id }) => id);
    setExcludedEntryIds(
      new Set(
        candidates
          .filter((candidate) =>
            isCodexContextModeHiddenFromAi(candidate.contextMode),
          )
          .map(({ id }) => id),
      ),
    );
    let current = true;
    void resolveConnectionsHiddenEntryIds(entry.projectId, ids)
      .then((hidden) => {
        if (current) setExcludedEntryIds(hidden);
      })
      .catch(() => {
        if (current)
          setExcludedEntryIds(
            new Set(
              candidates
                .filter((candidate) =>
                  isCodexContextModeHiddenFromAi(candidate.contextMode),
                )
                .map(({ id }) => id),
            ),
          );
      });
    return () => {
      current = false;
    };
  }, [candidates, entry.projectId]);

  useEffect(() => {
    if (!other || !open) return;
    const selected = entries.find((item) => item.id === other.id);
    if (!selected || selected.projectId !== entry.projectId) {
      setOther(null);
      setResult(null);
      onOpenChange(false);
      return;
    }
    if (selected !== other) setOther(selected);
  }, [entries, entry.id, entry.projectId, open, other, onOpenChange]);

  const otherId = other?.id;
  useEffect(() => {
    if (!otherId || !open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      if (timer !== undefined) clearTimeout(timer);
      const request = ++requestRef.current;
      setResult({ kind: "searching" });
      timer = setTimeout(() => {
        void (async () => {
          try {
            const relations = await listCodexRelations(entry.projectId);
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
            const found = searchConnections({
              relations: validRelations,
              entries,
              projectId: entry.projectId,
              startId: entry.id,
              endId: otherId,
            });
            const ids =
              found.kind === "list" ||
              found.kind === "cutoff_paths" ||
              found.kind === "cutoff_expansions"
                ? [...new Set(found.paths.flatMap((path) => path.entryIds))]
                : [];
            let hidden: ReadonlySet<string>;
            try {
              hidden = await resolveConnectionsHiddenEntryIds(
                entry.projectId,
                ids,
              );
            } catch {
              hidden = new Set(
                entries
                  .filter(
                    (item) =>
                      ids.includes(item.id) &&
                      isCodexContextModeHiddenFromAi(item.contextMode),
                  )
                  .map(({ id }) => id),
              );
            }
            if (active && requestRef.current === request) {
              setRelationDetails(
                new Map(validRelations.map((row) => [row.id, row])),
              );
              setExcludedEntryIds(hidden);
              setResult(found);
            }
          } catch {
            if (active && requestRef.current === request)
              setResult({ kind: "read_error" });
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
  }, [entries, entry.id, entry.projectId, otherId, open]);

  const kindLabel = (type: string) => {
    const builtin: Record<string, string> = {
      character: "codex.connections.kindCharacter",
      location: "codex.connections.kindLocation",
      item: "codex.connections.kindItem",
      lore: "codex.connections.kindLore",
    };
    const key = builtin[type];
    return key
      ? t(key)
      : (types.find((item) => item.slug === type)?.label ?? type);
  };
  const sameQuery = query.toLowerCase() === entry.name.toLowerCase();
  const entryNames = new Map(entries.map(({ id, name }) => [id, name]));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="min-w-0 w-[calc(100%-2rem)] max-h-[calc(100%-2rem)] max-w-[452px] gap-3 overflow-y-auto p-4 text-sm max-[420px]:w-[calc(100%-1rem)] max-[420px]:px-3"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="min-w-0 gap-3">
          <DialogTitle className="min-w-0 text-base">
            {t("codex.connections.title")}
          </DialogTitle>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-md bg-muted px-3 py-2">
            <span className="min-w-0 flex-1 break-all">
              {t("codex.connections.thisEntry", { name: entry.name })}
            </span>
            {other && (
              <>
                <span className="min-w-0 flex-1 break-all">
                  {t("codex.connections.otherEntry", { name: other.name })}
                </span>
                <button
                  type="button"
                  className="ml-auto shrink-0 rounded px-1 text-xs underline underline-offset-2 focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  onClick={() => {
                    setOther(null);
                    setQuery("");
                    setResult(null);
                  }}
                >
                  {t("codex.connections.pickChange")}
                </button>
              </>
            )}
          </div>
          {!other ? (
            <div className="space-y-2">
              <label className="block space-y-1">
                <span>{t("codex.connections.otherEntryLabel")}</span>
                <input
                  ref={inputRef}
                  className="w-full rounded border border-input bg-background px-2 py-1.5"
                  type="text"
                  placeholder={t("codex.connections.searchPlaceholder")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              {trimmed && candidates.length > 0 && (
                <ul className="divide-y divide-border rounded border border-border bg-background">
                  {candidates.map((candidate) => (
                    <li key={candidate.id}>
                      <button
                        type="button"
                        className="flex w-full min-w-0 items-center gap-2 px-2 py-2 text-left hover:bg-accent"
                        onClick={() => {
                          setOther(candidate);
                          setResult({ kind: "searching" });
                        }}
                      >
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs">
                          {kindLabel(candidate.type)}
                        </span>
                        <span className="min-w-0 flex-1 break-all">
                          {candidate.name}
                        </span>
                        {excludedEntryIds.has(candidate.id) && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground">
                            {t("codex.connections.excludedTag")}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {trimmed && candidates.length === 0 && (
                <p role="status">
                  {sameQuery
                    ? t("codex.connections.pickSame")
                    : t("codex.connections.pickNone")}
                </p>
              )}
            </div>
          ) : (
            <ConnectionsResults
              result={result ?? { kind: "searching" }}
              entryNames={entryNames}
              relationDetails={relationDetails}
              excludedEntryIds={excludedEntryIds}
            />
          )}
          <DialogDescription className="leading-5">
            {t("chat.relationPath.timing")}
          </DialogDescription>
        </DialogHeader>
      </DialogContent>
    </Dialog>
  );
}
