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
import { useReapplyLedgerStore } from "./reapplyLedgerStore";
import {
  mergeReapplySummaries,
  summarizeReapply,
  type ReapplySummary,
} from "./reapplySummary";

const NO_PENDING: readonly string[] = [];

export interface LearnedRulesSectionProps {
  readonly projectId: string;
  readonly entryId: string;
}

/**
 * Codex 項目の詳細（追跡タブ）の、覚えた規則の一覧と［撤回］。撤回の前に確認を挟み、撤回の
 * 直後に確認待ちの提案を当て直して、結果を理由ごとに知らせる。当て直しが失敗しても規則は
 * 撤回済みなので、反映できていない撤回の ID を作品設定に控え（アプリを閉じても残る）、
 * ［もう一度反映する］で全部まとめて呼び直せる。実行中は、タブを離れて戻っても表示が続く。
 */
export default function LearnedRulesSection({
  projectId,
  entryId,
}: LearnedRulesSectionProps) {
  const { t } = useTranslation();
  const scenes = useTreeStore((state) => state.scenes);
  const treeProjectId = useTreeStore((state) => state.hydratedProjectId);
  const [rules, setRules] = useState<IdentityCorrectionRuleRevisionRow[]>([]);
  const [confirming, setConfirming] =
    useState<IdentityCorrectionRuleRevisionRow | null>(null);
  const [done, setDone] = useState<ReapplySummary | null>(null);
  const busy = useReapplyLedgerStore((state) => state.busy[projectId] === true);
  const pending = useReapplyLedgerStore(
    (state) => state.pending[projectId] ?? NO_PENDING,
  );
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

  // 反映できていない撤回の控えを、作品設定から 1 回だけ読む。
  useEffect(() => {
    void useReapplyLedgerStore.getState().hydrate(projectId);
  }, [projectId]);
  // 当て直しが終わったら（別のタブで動いていた分も）一覧を読み直す。
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) void load();
    wasBusy.current = busy;
  }, [busy, load]);

  /** 渡した版の当て直しを 1 本ずつ行う。成功した版は控えから消し、失敗した版は残す。 */
  const reapplyAll = useCallback(
    async (revisionIds: readonly string[]) => {
      const ledger = useReapplyLedgerStore.getState();
      ledger.setBusy(projectId, true);
      setDone(null);
      const summaries: ReapplySummary[] = [];
      let failed = false;
      try {
        for (const revisionId of revisionIds) {
          try {
            const result = await reapplyIdentityCorrectionRule(
              projectId,
              revisionId,
            );
            summaries.push(summarizeReapply(result.counts));
            await ledger.remove(projectId, revisionId);
          } catch {
            failed = true;
          }
        }
      } finally {
        // 開いたままの確認画面の控えは、成功しても失敗しても捨てる。捨てないと、撤回した結び先の
        // ままの提案を承認できてしまう（次に開く時に読み直される）。
        useCodexStructureExtractionStore.getState().clearProjection();
        ledger.setBusy(projectId, false);
      }
      if (!failed && mounted.current) {
        setDone(mergeReapplySummaries(summaries));
      }
    },
    [projectId],
  );

  const retire = useCallback(
    async (rule: IdentityCorrectionRuleRevisionRow) => {
      setConfirming(null);
      const ledger = useReapplyLedgerStore.getState();
      if (ledger.busy[projectId]) return;
      ledger.setBusy(projectId, true);
      setDone(null);
      let retiredId: string;
      try {
        retiredId = (await retireIdentityCorrectionRule(projectId, rule.id)).id;
      } catch {
        toast.error(t("common.error"));
        // 時間切れなどで結果が分からないまま、Native 側では撤回が成立していることがある。
        // その時に古い控えが残らないよう、失敗でも捨てる。
        useCodexStructureExtractionStore.getState().clearProjection();
        ledger.setBusy(projectId, false);
        return;
      }
      // 当て直しの前に控える（途中でアプリが閉じても、次に開いた時に呼び直せる）。
      await ledger.add(projectId, retiredId);
      await reapplyAll([retiredId]);
    },
    [projectId, reapplyAll, t],
  );

  const sceneLabel = (rule: IdentityCorrectionRuleRevisionRow): string => {
    if (rule.scope_kind !== "exact") return t("codex.learnedRules.scopeAny");
    const scene = scenes.find((item) => item.id === rule.scope_scene_id);
    // 木を読み込んだ作品に無い場面は、題が空の場面と分けて出す（規則そのものは撤回できる）。
    if (!scene && treeProjectId === projectId) {
      return t("codex.learnedRules.scopeSceneMissing");
    }
    return t("codex.learnedRules.scopeScene", {
      scene: scene?.title || t("common.untitled"),
    });
  };

  const showFailed = !busy && pending.length > 0;
  if (rules.length === 0 && !done && !busy && !showFailed) return null;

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
                disabled={busy}
                onClick={() => setConfirming(rule)}
              >
                {t("codex.learnedRules.retire")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {busy && (
        <p
          role="status"
          className="rounded border border-border px-2 py-1.5 text-xs text-muted-foreground"
          data-testid="codex-learned-rules-busy"
        >
          {t("codex.learnedRules.busy")}
        </p>
      )}
      {!busy && done && (
        <div
          role="status"
          className="space-y-1 rounded border border-border px-2 py-1.5 text-xs"
          data-testid="codex-learned-rules-done"
        >
          <p>{t("codex.learnedRules.done", { count: done.fixed })}</p>
          {done.notFixed.length > 0 && (
            <div>
              <p className="text-muted-foreground">
                {t("codex.learnedRules.notFixedTitle")}
              </p>
              <ul>
                {done.notFixed.map(({ reason, count }) => (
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
      {showFailed && (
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
            onClick={() => void reapplyAll(pending)}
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
