import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCodexStore } from "../codexStore";
import type { CodexEntry, CodexMatchRow } from "../api";
import { ensureConnectionsTranslations } from "./connectionsTranslations";
import { ConnectionsFilters } from "./ConnectionsFilters";
import { ConnectionsResults } from "./ConnectionsResults";
import { useConnectionsLookup } from "./useConnectionsLookup";

ensureConnectionsTranslations();

interface ConnectionsDialogProps {
  entry: CodexEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

export function ConnectionsDialog({
  entry,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: ConnectionsDialogProps) {
  const { t } = useTranslation();
  const types = useCodexStore((s) => s.types);
  const [query, setQuery] = useState("");
  const [other, setOther] = useState<CodexMatchRow | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const originRef = useRef({ id: entry.id, projectId: entry.projectId });
  const {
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
    filter,
  } = useConnectionsLookup({
    entry,
    query,
    open,
    other,
    setOther,
    onOpenChange,
  });

  useEffect(() => {
    if (
      originRef.current.id !== entry.id ||
      originRef.current.projectId !== entry.projectId
    ) {
      originRef.current = { id: entry.id, projectId: entry.projectId };
      setOther(null);
      onOpenChange(false);
    }
  }, [entry.id, entry.projectId, onOpenChange]);
  useEffect(() => {
    if (!open) {
      setOther(null);
      setQuery("");
    }
  }, [open]);
  useEffect(() => {
    if (!other) inputRef.current?.focus();
  }, [other]);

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
  // 調べている間の文は注記の上に、結果は見出し部の外に置く。
  const searching = !result || result.kind === "searching";
  const results = other && (
    <ConnectionsResults
      result={result ?? { kind: "searching" }}
      entryNames={new Map(entries.map(({ id, name }) => [id, name]))}
      relationDetails={relationDetails}
      evidenceRelationIds={filter?.value.evidenceRelationIds}
      excludedEntryIds={resultExcludedEntryIds}
      unverifiedEntryIds={resultUnverifiedEntryIds}
    />
  );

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
            <span className="min-w-0 break-words">
              {t("codex.connections.thisEntry", { name: entry.name })}
            </span>
            {other && (
              <>
                <span className="min-w-0 break-words">
                  {t("codex.connections.otherEntry", { name: other.name })}
                </span>
                <button
                  type="button"
                  className="ml-auto shrink-0 rounded px-1 text-xs underline underline-offset-2 focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  onClick={() => {
                    setOther(null);
                    setQuery("");
                  }}
                >
                  {t("codex.connections.pickChange")}
                </button>
              </>
            )}
          </div>
          {!other && (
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
              {query.trim() && candidates.length > 0 && (
                <ul className="divide-y divide-border rounded border border-border bg-background">
                  {candidates.map((candidate) => (
                    <li key={candidate.id}>
                      <button
                        type="button"
                        className="flex w-full min-w-0 items-center gap-2 px-2 py-2 text-left hover:bg-accent"
                        onClick={() => setOther(candidate)}
                      >
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs">
                          {kindLabel(candidate.type)}
                        </span>
                        <span className="min-w-0 flex-1 break-words">
                          {candidate.name}
                        </span>
                        {candidateExcludedEntryIds.has(candidate.id) && (
                          <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-xs text-muted-foreground">
                            {t("codex.connections.excludedTag")}
                          </span>
                        )}
                        {candidateUnverifiedEntryIds.has(candidate.id) && (
                          <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-xs text-amber-700 dark:text-amber-300">
                            {t("codex.connections.cannotVerifyTag")}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {pending && (
                <p role="status">
                  {failed
                    ? t("chat.relationPath.notice10")
                    : t("common.loading")}
                </p>
              )}
              {!pending && query.trim() && candidates.length === 0 && (
                <p role="status">
                  {sameQuery
                    ? t("codex.connections.pickSame")
                    : t("codex.connections.pickNone")}
                </p>
              )}
            </div>
          )}
          {searching && results}
          <DialogDescription className="leading-5">
            {t("chat.relationPath.timing")}
          </DialogDescription>
        </DialogHeader>
        {other && filter && (
          <ConnectionsFilters {...filter} fields={["evidence", "categories"]} />
        )}
        {!searching && results}
      </DialogContent>
    </Dialog>
  );
}
