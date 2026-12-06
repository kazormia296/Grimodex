import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { DialogFooter } from "@/components/ui/dialog";
import { ResponsiveAlertDialog } from "@/components/ui/responsive-alert-dialog";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStructureExtractionStore } from "../codexStructureExtractionStore";
import {
  listIdentityCorrectionRules,
  reapplyIdentityCorrectionRule,
  retireIdentityCorrectionRule,
  type IdentityCorrectionRuleRevisionRow,
} from "../identityCorrectionApi";
import { mustLinkRulesForEntry } from "./currentRules";
import "./learnedRulesTranslations";
import { summarizeReapply, type ReapplySummary } from "./reapplySummary";

type Notice =
  | { readonly kind: "done"; readonly summary: ReapplySummary }
  | { readonly kind: "failed"; readonly revisionId: string };

export interface LearnedRulesSectionProps {
  readonly projectId: string;
  readonly entryId: string;
}

/**
 * Codex 項目の詳細（追跡タブ）の、覚えた規則の一覧と［撤回］。撤回の前に確認を挟み、撤回の
 * 直後に確認待ちの提案を当て直して、結果を理由ごとに知らせる。当て直しが失敗しても規則は
 * 撤回済みなので、［もう一度反映する］で同じ引数で呼び直せる。
 */
export default function LearnedRulesSection({
  projectId,
  entryId,
}: LearnedRulesSectionProps) {
  const { t } = useTranslation();
  const scenes = useTreeStore((state) => state.scenes);
  const [rules, setRules] = useState<IdentityCorrectionRuleRevisionRow[]>([]);
  const [confirming, setConfirming] =
    useState<IdentityCorrectionRuleRevisionRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const rows = await listIdentityCorrectionRules(projectId);
      if (mounted.current) setRules(mustLinkRulesForEntry(rows, entryId));
    } catch {
      // 読めない時は一覧を出さない（撤回の入口が無いだけで、ほかの操作は止めない）。
    }
  }, [entryId, projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const reapply = useCallback(
    async (revisionId: string) => {
      setBusy(true);
      try {
        const result = await reapplyIdentityCorrectionRule(
          projectId,
          revisionId,
        );
        if (mounted.current) {
          setNotice({ kind: "done", summary: summarizeReapply(result.counts) });
        }
      } catch {
        if (mounted.current) setNotice({ kind: "failed", revisionId });
      } finally {
        // 開いたままの確認画面の控えは、成功しても失敗しても捨てる。捨てないと、撤回した結び先の
        // ままの提案を承認できてしまう（次に開く時に読み直される）。
        useCodexStructureExtractionStore.getState().clearProjection();
        if (mounted.current) setBusy(false);
      }
    },
    [projectId],
  );

  const retire = useCallback(
    async (rule: IdentityCorrectionRuleRevisionRow) => {
      setConfirming(null);
      setBusy(true);
      setNotice(null);
      let retiredId: string;
      try {
        retiredId = (await retireIdentityCorrectionRule(projectId, rule.id)).id;
      } catch {
        toast.error(t("common.error"));
        // 時間切れなどで結果が分からないまま、Native 側では撤回が成立していることがある。
        // その時に古い控えが残らないよう、失敗でも捨てる。
        useCodexStructureExtractionStore.getState().clearProjection();
        if (mounted.current) setBusy(false);
        void load();
        return;
      }
      void load();
      await reapply(retiredId);
    },
    [load, projectId, reapply, t],
  );

  const sceneLabel = (rule: IdentityCorrectionRuleRevisionRow): string => {
    if (rule.scope_kind !== "exact") return t("codex.learnedRules.scopeAny");
    const title = scenes.find(
      (scene) => scene.id === rule.scope_scene_id,
    )?.title;
    return t("codex.learnedRules.scopeScene", {
      scene: title || t("common.untitled"),
    });
  };

  if (rules.length === 0 && !notice) return null;
  // 反映の失敗の知らせが出ている間は、別の規則を撤回しない（知らせと［もう一度反映する］が消えるため）。
  const retireDisabled = busy || notice?.kind === "failed";

  return (
    <section
      className="space-y-1.5"
      data-testid="codex-learned-rules"
      aria-label={t("codex.learnedRules.title")}
    >
      <h4 className="text-xs font-medium text-muted-foreground">
        {t("codex.learnedRules.title")}
      </h4>
      {rules.length > 0 && (
        <ul className="space-y-1">
          {rules.map((rule) => (
            <li
              key={rule.id}
              className="flex items-center justify-between gap-2 text-xs"
              data-testid={`codex-learned-rule-${rule.id}`}
            >
              <span className="min-w-0 flex-1 truncate">
                {t("codex.learnedRules.rule", { surface: rule.surface_text })}
                <span className="ml-2 text-muted-foreground">
                  {sceneLabel(rule)}
                </span>
              </span>
              <button
                type="button"
                className="shrink-0 rounded px-1.5 py-0.5 text-destructive hover:bg-destructive/10 disabled:opacity-40"
                disabled={retireDisabled}
                onClick={() => setConfirming(rule)}
              >
                {t("codex.learnedRules.retire")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {notice?.kind === "done" && (
        <div
          role="status"
          className="space-y-1 rounded border border-border px-2 py-1.5 text-xs"
          data-testid="codex-learned-rules-done"
        >
          <p>{t("codex.learnedRules.done", { count: notice.summary.fixed })}</p>
          {notice.summary.notFixed.length > 0 && (
            <div>
              <p className="text-muted-foreground">
                {t("codex.learnedRules.notFixedTitle")}
              </p>
              <ul>
                {notice.summary.notFixed.map(({ reason, count }) => (
                  <li
                    key={reason}
                    className="flex justify-between gap-2"
                    data-testid={`codex-learned-rules-not-fixed-${reason}`}
                  >
                    <span>{t(`codex.learnedRules.reason.${reason}`)}</span>
                    <span>{count}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {notice?.kind === "failed" && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded border border-border px-2 py-1.5 text-xs"
          data-testid="codex-learned-rules-failed"
        >
          <span>{t("codex.learnedRules.failed")}</span>
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-primary hover:bg-primary/10 disabled:opacity-40"
            disabled={busy}
            onClick={() => void reapply(notice.revisionId)}
          >
            {t("codex.learnedRules.retry")}
          </button>
        </div>
      )}
      <ResponsiveAlertDialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        testId="codex-learned-rules-confirm"
        title={t("codex.learnedRules.confirmTitle")}
        description={t("codex.learnedRules.confirmBody")}
      >
        <DialogFooter className="gap-2 sm:justify-end">
          <button
            type="button"
            onClick={() => setConfirming(null)}
            className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t("codex.learnedRules.cancel")}
          </button>
          <button
            type="button"
            onClick={() => confirming && void retire(confirming)}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t("codex.learnedRules.confirm")}
          </button>
        </DialogFooter>
      </ResponsiveAlertDialog>
    </section>
  );
}
