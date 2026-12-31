import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  editRelationCategory,
  listCategoryNames,
} from "../relationClassify/editRelationCategory";
import { CATEGORY_LENGTH, checkName } from "../relationClassify/names";
import { ensureConnectionsTranslations } from "./connectionsTranslations";

ensureConnectionsTranslations();

function focusDraft(node: HTMLInputElement | null) {
  node?.focus();
  node?.select();
}

interface RelationCategoryEditorProps {
  projectId: string;
  ids: readonly string[];
  category: string | null;
  source: "ai" | "human" | null;
  expected?: { name: string; category: string };
  onApplied?: (ids: string[], category: string | null, pending: number) => void;
  onReload: () => Promise<void>;
  onError?: (failed: boolean) => void;
}

export function RelationCategoryEditor({
  projectId,
  ids,
  category,
  source,
  expected,
  onApplied,
  onReload,
  onError,
}: RelationCategoryEditorProps) {
  const { t } = useTranslation();
  const listId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setLocalFailure] = useState(false);
  const setFailed = onError ?? setLocalFailure;
  const pending = useRef(false);
  const validation = checkName(draft ?? "", CATEGORY_LENGTH);
  const label = "codex.connections.classify.";

  async function start() {
    if (pending.current) return;
    pending.current = true;
    setFailed(false);
    setBusy(true);
    try {
      setSuggestions(await listCategoryNames(projectId));
      setDraft(category ?? "");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  async function save(value: string | null) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      const { updated, pending: count } = await editRelationCategory(
        projectId,
        ids,
        value,
        expected,
      );
      onApplied?.(updated, value, count);
    } catch {
      setFailed(true);
    } finally {
      setDraft(null);
      try {
        await onReload();
      } catch {
        // 書込みの成否は保存時の応答で決める。
      }
      setBusy(false);
      pending.current = false;
    }
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
      <span className="text-muted-foreground">{t(label + "category")}</span>
      <bdi className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {category ?? t(label + "ungrouped")}
      </bdi>
      {source && category !== null && (
        <span className="text-muted-foreground">{t(label + source)}</span>
      )}
      {ids.length > 0 &&
        (draft === null ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => void start()}
          >
            {t(label + "edit")}
          </Button>
        ) : (
          <form
            className="flex w-full min-w-0 flex-wrap items-end gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!validation.error) void save(validation.name);
            }}
          >
            <label className="min-w-0 grow space-y-1">
              <span>{t(label + "category")}</span>
              <input
                ref={focusDraft}
                className="block w-full min-w-0 rounded border border-input bg-background px-2 py-1 text-foreground aria-invalid:border-destructive"
                list={listId}
                value={draft}
                disabled={busy}
                aria-invalid={!!validation.error}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <datalist id={listId}>
              {suggestions.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <Button
              type="submit"
              size="xs"
              disabled={busy || !!validation.error}
            >
              {t("common.save")}
            </Button>
            {category !== null && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void save(null)}
              >
                {t(label + "remove")}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => setDraft(null)}
            >
              {t("common.cancel")}
            </Button>
          </form>
        ))}
      {failed && (
        <p role="alert" className="w-full text-destructive">
          {t(label + "failed")}
        </p>
      )}
    </div>
  );
}
