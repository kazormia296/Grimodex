import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { DialogFooter } from "@/components/ui/dialog";
import { ResponsiveAlertDialog } from "@/components/ui/responsive-alert-dialog";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStructureExtractionStore } from "../codexStructureExtractionStore";
import {
  listIdentityCorrectionRules,
  retireIdentityCorrectionRule,
  type IdentityCorrectionRuleRevisionRow,
} from "../identityCorrectionApi";
import { currentSurfaceRulesForEntry } from "./currentRules";
import "./learnedRulesTranslations";
import {
  useReapplyLedgerStore,
  type PendingReapply,
} from "./reapplyLedgerStore";
import { ReapplyResult } from "./ReapplyResult";
import { reapplyRuleRevisions } from "./reapplyRuleRevisions";
import type { ReapplySummary } from "./reapplySummary";

const NO_PENDING: readonly PendingReapply[] = [];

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
  const allPending = useReapplyLedgerStore(
    (state) => state.pending[projectId] ?? NO_PENDING,
  );
  const deferred = useReapplyLedgerStore((state) => state.deferred[projectId]);
  // 撤回の再試行はここ。覚えるの再試行は、確認画面に出す。
  const pending = useMemo(
    () => allPending.filter(({ kind }) => kind === "retire"),
    [allPending],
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
      if (mounted.current) setRules(currentSurfaceRulesForEntry(rows, entryId));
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
    async (
      entries: readonly PendingReapply[],
      isCurrent = captureWorkspaceWriteScope(projectId).isCurrent,
    ) => {
      setDone(null);
      const { summaries, failed } = await reapplyRuleRevisions(
        projectId,
        entries,
        { isCurrent },
      );
      if (isCurrent() && !failed && summaries.retire && mounted.current) {
        setDone(summaries.retire);
      }
    },
    [projectId],
  );

  const retire = useCallback(
    async (rule: IdentityCorrectionRuleRevisionRow) => {
      setConfirming(null);
      const ledger = useReapplyLedgerStore.getState();
      if (ledger.busy[projectId]) return;
      const workspace = captureWorkspaceWriteScope(projectId);
      ledger.setBusy(projectId, true);
      setDone(null);
      let queued: PendingReapply | undefined;
      try {
        if (!workspace.isCurrent()) return;
        const { id } = await retireIdentityCorrectionRule(
          workspace.projectId,
          rule.id,
        );
        await ledger.add(projectId, id, "retire", workspace.isCurrent);
        queued = { id, kind: "retire" };
      } catch {
        if (!workspace.isCurrent()) return;
        toast.error(t("common.error"));
        // 時間切れなどで結果が分からないまま、Native 側では撤回が成立していることがある。
        // その時に古い控えが残らないよう、失敗でも捨てる。
        useCodexStructureExtractionStore.getState().clearProjection();
        return;
      } finally {
        if (!queued || !workspace.isCurrent()) ledger.setBusy(projectId, false);
      }
      if (workspace.isCurrent())
        await reapplyAll([queued], workspace.isCurrent);
    },
    [projectId, reapplyAll, t],
  );

  const sceneLabel = (rule: IdentityCorrectionRuleRevisionRow): string => {
    if (rule.kind === "cannot-link-surface" || rule.scope_kind !== "exact") {
      return t("codex.learnedRules.scopeAny");
    }
    const scene = scenes.find((item) => item.id === rule.scope_scene_id);
    // 木を読み込んだ作品に無い場面は、題が空の場面と分けて出す（規則そのものは撤回できる）。
    if (!scene && treeProjectId === projectId) {
      return t("codex.learnedRules.scopeSceneMissing");
    }
    return t("codex.learnedRules.scopeScene", {
      scene: scene?.title || t("common.untitled"),
    });
  };

  const hasFailure = pending.some(({ id }) => !deferred?.has(id));
  const showRetry = !busy && pending.length > 0;
  if (rules.length === 0 && !done && !busy && !showRetry) return null;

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
                {rule.kind === "cannot-link-surface" ? (
                  <>
                    <span aria-hidden="true">
                      {t("codex.learnedRules.exclusion", {
                        surface: rule.surface_text,
                      })}
                    </span>
                    <span className="sr-only">
                      {t("codex.learnedRules.exclusionLabel", {
                        surface: rule.surface_text,
                      })}
                    </span>
                  </>
                ) : (
                  t("codex.learnedRules.rule", { surface: rule.surface_text })
                )}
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
        <ReapplyResult
          summary={done}
          doneKey="codex.learnedRules.done"
          testId="codex-learned-rules-done"
          reasonTestIdPrefix="codex-learned-rules-not-fixed-"
        />
      )}
      {showRetry && (
        <div
          role={hasFailure ? "alert" : undefined}
          className="flex items-center justify-between gap-2 rounded border border-border px-2 py-1.5 text-xs"
          data-testid={hasFailure ? "codex-learned-rules-failed" : undefined}
        >
          {hasFailure && <span>{t("codex.learnedRules.failed")}</span>}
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
        description={t(
          confirming?.kind === "cannot-link-surface"
            ? "codex.learnedRules.confirmExclusion"
            : "codex.learnedRules.confirmBody",
        )}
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
