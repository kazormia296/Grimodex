import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import i18next from "i18next";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { useRenamePropagationStore } from "./renamePropagationStore";
import {
  applyRenamePropagation,
  isRenameVersionMismatch,
} from "./renameEngine";
import type { RenameOccurrence, RenameSourceKind } from "./detectOccurrences";

const kindLabels = (): Record<RenameSourceKind, string> => ({
  "scene-body": i18next.t("codex.rename.kindSceneBody"),
  "node-title": i18next.t("codex.rename.kindNodeTitle"),
  "node-synopsis": i18next.t("codex.rename.kindNodeSynopsis"),
  "codex-summary": i18next.t("codex.rename.kindCodexSummary"),
  "codex-content": i18next.t("codex.rename.kindCodexContent"),
  "codex-notes": i18next.t("codex.rename.kindCodexNotes"),
  "codex-detail": i18next.t("codex.rename.kindCodexDetail"),
  "codex-relation-label": i18next.t("codex.rename.kindCodexRelationLabel"),
});

function occKey(o: RenameOccurrence): string {
  const s = o.source;
  return `${s.kind}:${s.refId}:${s.detailDefinitionId ?? ""}:${o.from}-${o.to}`;
}

interface Group {
  key: string;
  label: string;
  kindLabel: string;
  items: RenameOccurrence[];
}

/**
 * Modal preview for Codex rename propagation (Item C). Lists every plain-text
 * occurrence of the old name; the user confirms which to rewrite to the new
 * name. Ambiguous renames (another entry shares the name) default every row
 * OFF and show a warning. Occurrences that are a whole ruby base get the reading typed
 * here; those overlapping only part of one are shown read-only (not rewritable).
 */
export function RenamePropagationDialog() {
  const { t, i18n } = useTranslation();
  const pending = useRenamePropagationStore((s) => s.pending);
  const isApplying = useRenamePropagationStore((s) => s.isApplying);
  const setApplying = useRenamePropagationStore((s) => s.setApplying);
  const close = useRenamePropagationStore((s) => s.close);

  const occurrences = useMemo(
    () => pending?.result.occurrences ?? [],
    [pending],
  );
  const ambiguous = pending?.result.ambiguous ?? false;

  const initialReading =
    occurrences.find((o) => o.rubyReading)?.rubyReading ?? "";
  // 読みが分かれる時は、ルビの行を作者が選んだ時だけ改名する。
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  // 未編集の時だけ各行の読みを残す。初期値への書き戻しも編集に含める。
  const [rubyReading, setRubyReading] = useState<string>();
  useEffect(() => {
    if (!pending) return;
    const mixed = occurrences.some(
      (o) => o.rubyReading !== undefined && o.rubyReading !== initialReading,
    );
    const init: Record<string, boolean> = {};
    for (const o of occurrences) {
      init[occKey(o)] =
        !ambiguous && !o.ruby && !(mixed && o.rubyReading !== undefined);
    }
    setChecked(init);
    setRubyReading(undefined);
  }, [pending, occurrences, ambiguous, initialReading]);

  const groups = useMemo<Group[]>(() => {
    const labels = kindLabels();
    const map = new Map<string, Group>();
    for (const o of occurrences) {
      const s = o.source;
      const gkey = `${s.kind}:${s.refId}:${s.detailDefinitionId ?? ""}`;
      let g = map.get(gkey);
      if (!g) {
        g = {
          key: gkey,
          label: s.refLabel,
          kindLabel: labels[s.kind],
          items: [],
        };
        map.set(gkey, g);
      }
      g.items.push(o);
    }
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [occurrences, i18n.language]);

  const selected = occurrences.filter((o) => checked[occKey(o)] && !o.ruby);
  const selectableCount = occurrences.filter((o) => !o.ruby).length;

  const hasRuby = occurrences.some((o) => o.rubyReading !== undefined);

  const setAll = (value: boolean) => {
    const next: Record<string, boolean> = {};
    for (const o of occurrences) next[occKey(o)] = value && !o.ruby;
    setChecked(next);
  };

  const handleApply = async () => {
    if (!pending || selected.length === 0) return;
    setApplying(true);
    try {
      await applyRenamePropagation({
        projectId: getCurrentProjectId(),
        entryId: pending.entryId,
        oldName: pending.oldName,
        newName: pending.newName,
        selected,
        rubyReading,
      });
      close();
    } catch (e) {
      console.error("[codexRename] apply failed", e);
      if (isRenameVersionMismatch(e)) {
        // 準備の後に対象の版が進んだ。何も書き換わっておらず、準備時の版が古いので、
        // 押し直しても同じ失敗になる。閉じて、名前を変え直す（再準備）に任せる。
        toast.error(t("codex.rename.applyStale"));
        close();
        return;
      }
      // commit の後の失敗（受領の欠け、通信の不明など）は、書き換わっているかもしれない。
      toast.error(t("codex.rename.applyFailed"));
      setApplying(false);
    }
  };

  return (
    <Dialog open={!!pending} onOpenChange={(o) => !o && close()}>
      <DialogContent className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 overflow-hidden">
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {t("codex.rename.dialogTitle", {
              oldName: pending?.oldName,
              newName: pending?.newName,
            })}
          </DialogTitle>
          <DialogDescription>
            {t("codex.rename.dialogDesc", { count: occurrences.length })}
          </DialogDescription>
        </DialogHeader>

        {ambiguous && (
          <div className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            {t("codex.rename.ambiguousWarning")}
          </div>
        )}

        {hasRuby && (
          <label className="flex shrink-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{t("codex.rename.rubyReading")}</span>
            <input
              type="text"
              value={rubyReading ?? initialReading}
              onChange={(e) => setRubyReading(e.target.value)}
              disabled={isApplying}
              data-testid="rename-ruby-reading"
              className="w-40 rounded border border-border bg-background px-2 py-1 text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <span>{t("codex.rename.rubyReadingHint")}</span>
          </label>
        )}

        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <button className="hover:underline" onClick={() => setAll(true)}>
            {t("codex.rename.selectAll")}
          </button>
          <span>/</span>
          <button className="hover:underline" onClick={() => setAll(false)}>
            {t("codex.rename.deselectAll")}
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
          {groups.map((g) => (
            <div key={g.key} className="space-y-1">
              <div className="sticky top-0 z-10 bg-popover py-1 text-xs font-medium text-muted-foreground">
                <span className="rounded bg-muted px-1.5 py-0.5">
                  {g.kindLabel}
                </span>{" "}
                {g.label}
              </div>
              {g.items.map((o) => {
                const key = occKey(o);
                return (
                  <label
                    key={key}
                    className={`flex cursor-pointer items-start gap-2 rounded px-2 py-1 text-sm hover:bg-accent/40 ${
                      o.ruby ? "opacity-50" : ""
                    }`}
                  >
                    <Checkbox
                      checked={!!checked[key]}
                      disabled={o.ruby}
                      onCheckedChange={(v) =>
                        setChecked((prev) => ({ ...prev, [key]: !!v }))
                      }
                      className="mt-0.5"
                    />
                    <span className="min-w-0 break-words">
                      <span className="text-muted-foreground">{o.before}</span>
                      <span className="rounded bg-primary/15 px-0.5 font-medium text-primary">
                        {o.hit}
                      </span>
                      {o.rubyReading && (
                        <span className="text-muted-foreground">
                          {`（${o.rubyReading}）`}
                        </span>
                      )}
                      <span className="text-muted-foreground">{o.after}</span>
                      {o.ruby && (
                        <span className="ml-1 text-[10px] text-amber-600">
                          {t("codex.rename.rubyExcluded")}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          ))}
        </div>

        <DialogFooter className="shrink-0 items-center gap-2 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {t("codex.rename.selectedCount", {
              selected: selected.length,
              total: selectableCount,
            })}
          </span>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={close} disabled={isApplying}>
              {t("common.cancel")}
            </Button>
            <Button
              onClick={handleApply}
              disabled={isApplying || selected.length === 0}
            >
              {isApplying
                ? t("codex.rename.applying")
                : t("codex.rename.applyButton", { count: selected.length })}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
