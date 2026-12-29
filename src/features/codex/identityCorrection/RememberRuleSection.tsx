import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { refreshCodexStructureReviewAfterRuleReapply } from "../codexStructureExtractionApi";
import type {
  CodexEntityReviewProposal,
  CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  createIdentityCorrectionRule,
  listIdentityCorrectionRules,
  supersedeIdentityCorrectionRule,
  type IdentityCorrectionRuleFields,
  type IdentityCorrectionRuleRevisionRow,
} from "../identityCorrectionApi";
import { captureRuleWorkspace } from "../reviewWorkspace";
import "./learnedRulesTranslations";
import { ReapplyResult } from "./ReapplyResult";
import {
  useReapplyLedgerStore,
  type PendingReapply,
} from "./reapplyLedgerStore";
import { reapplyRuleRevisions } from "./reapplyRuleRevisions";
import type { ReapplySummary } from "./reapplySummary";
import {
  rememberRuleState,
  rememberRuleTarget,
  type RememberRuleState,
} from "./rememberRule";
import { RememberExclusionSection } from "./RememberExclusionSection";
import {
  hasSurfaceLinkRule,
  isSurfaceLinkRuleConflict,
} from "./surfaceLinkRule";

const NO_PENDING: readonly PendingReapply[] = [];

export interface RememberRuleSectionProps {
  readonly proposal: CodexEntityReviewProposal;
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
  readonly projectId: string;
  readonly includeExclusion?: boolean;
}

function sameState(a: RememberRuleState | null, b: RememberRuleState | null) {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  return (
    a.kind !== "replace" ||
    (b.kind === "replace" &&
      a.previousRevisionId === b.previousRevisionId &&
      a.previousEntryId === b.previousEntryId)
  );
}

/**
 * 確認画面の提案の詳細の、「次からも覚える」。既存の項目に結んである提案の表記を、作品全体の
 * 「この表記はこの項目」の規則として覚え、確認待ちの提案を当て直す（Codex は書き換えない）。
 *
 * 出す条件は `rememberRuleTarget`（提案）と `rememberRuleState`（今の規則）。押した時にもう一度
 * 規則を読み、表示中の形と違えば何も書かずに区画を更新する。覚えた後は区画が消える（同じ規則を
 * 覚えている）ので、結果と失敗の知らせは、区画を出す条件とは独立に持つ。
 */
export default function RememberRuleSection({
  proposal,
  catalog,
  projectId,
  includeExclusion,
}: RememberRuleSectionProps) {
  const { t } = useTranslation();
  const target = useMemo(
    () => rememberRuleTarget(proposal, catalog),
    [proposal, catalog],
  );
  const existingEntryIds = useMemo(
    () => new Set((catalog?.entities ?? []).map((entity) => entity.sourceKey)),
    [catalog],
  );
  const [rules, setRules] = useState<
    IdentityCorrectionRuleRevisionRow[] | null
  >(null);
  const [done, setDone] = useState<ReapplySummary | null>(null);
  const busy = useReapplyLedgerStore((state) => state.busy[projectId] === true);
  const allPending = useReapplyLedgerStore(
    (state) => state.pending[projectId] ?? NO_PENDING,
  );
  const deferred = useReapplyLedgerStore((state) => state.deferred[projectId]);
  const pending = useMemo(
    () => allPending.filter(({ kind }) => kind === "learn"),
    [allPending],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 反映できていない「覚える」の控えを、作品設定から 1 回だけ読む（アプリを閉じても残る）。
  useEffect(() => {
    void useReapplyLedgerStore.getState().hydrate(projectId);
  }, [projectId]);

  const targetKey = target ? `${target.surface}\u0000${target.entryId}` : null;
  const load = useCallback(async () => {
    if (targetKey === null) return;
    try {
      const rows = await listIdentityCorrectionRules(projectId);
      if (mounted.current) setRules(rows);
    } catch {
      // 読めない時は区画を出さない（何も覚えないだけで、ほかの操作は止めない）。
      if (mounted.current) setRules(null);
    }
  }, [projectId, targetKey]);
  useEffect(() => {
    setRules(null);
    void load();
  }, [load]);
  // 当て直しが終わったら（撤回など、別の操作の分も）規則を読み直す。
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy) void load();
    wasBusy.current = busy;
  }, [busy, load]);

  const state =
    target && rules
      ? rememberRuleState(
          rules,
          target.surface,
          target.entryId,
          existingEntryIds,
        )
      : null;
  const previousName =
    state?.kind === "replace"
      ? (catalog?.entities.find(
          (entity) => entity.sourceKey === state.previousEntryId,
        )?.name ?? null)
      : null;
  // 置き換え前の項目の名前が名簿に無ければ、文を作れないので出さない。
  const shown = state && (state.kind === "learn" || previousName !== null);

  const reapply = useCallback(
    async (
      entries: readonly PendingReapply[],
      isCurrent = captureRuleWorkspace(projectId),
    ) => {
      setDone(null);
      if (!isCurrent) return load();
      const { summaries, failed, reloadFailed } = await reapplyRuleRevisions(
        projectId,
        entries,
        {
          refreshReview: refreshCodexStructureReviewAfterRuleReapply,
          isCurrent,
        },
      );
      if (!reloadFailed && !isCurrent()) return;
      // 読み直しに失敗すると確認画面の中身ごと消えるので、画面の外に知らせる。
      if (!failed && reloadFailed) {
        toast.warning(t("codex.rememberRule.reloadFailed"));
      }
      if (!failed && summaries.learn && mounted.current) {
        setDone(summaries.learn);
      }
    },
    [load, projectId, t],
  );

  const remember = useCallback(async () => {
    const ledger = useReapplyLedgerStore.getState();
    if (!target || !state || ledger.busy[projectId]) return;
    const isCurrent = captureRuleWorkspace(projectId);
    if (!isCurrent) return load();
    const workspace = captureWorkspaceWriteScope(projectId);
    // 規則を読む前に印を立て、二重に押せないようにする。
    ledger.setBusy(projectId, true);
    setDone(null);
    let queued: PendingReapply | undefined;
    try {
      const fresh = await listIdentityCorrectionRules(projectId);
      if (!isCurrent()) return;
      if (hasSurfaceLinkRule(fresh, "cannot-link-surface", target)) {
        toast.error(t("codex.rememberExclusion.negativeConflict"));
        return;
      }
      const now = rememberRuleState(
        fresh,
        target.surface,
        target.entryId,
        existingEntryIds,
      );
      if (now === null || !sameState(now, state)) {
        // 表示中の形と違う。「覚える」の押下で黙って置き換えたりせず、区画を更新するだけにする。
        if (mounted.current) setRules(fresh);
        return;
      }
      const fields: IdentityCorrectionRuleFields = {
        kind: "must-link-surface",
        scopeKind: "any",
        surfaceText: target.surface,
        entryId: target.entryId,
      };
      const written =
        now.kind === "replace"
          ? await supersedeIdentityCorrectionRule(
              projectId,
              now.previousRevisionId,
              fields,
            )
          : await createIdentityCorrectionRule(projectId, fields);
      await ledger.add(projectId, written.id, "learn", workspace.isCurrent);
      queued = { id: written.id, kind: "learn" };
    } catch (error) {
      if (!isCurrent()) return;
      toast.error(
        t(
          isSurfaceLinkRuleConflict(error)
            ? "codex.rememberExclusion.negativeConflict"
            : "common.error",
        ),
      );
      return;
    } finally {
      if (!queued || !isCurrent()) ledger.setBusy(projectId, false);
    }
    if (isCurrent()) await reapply([queued], isCurrent);
  }, [existingEntryIds, load, projectId, reapply, state, t, target]);

  const hasFailure = pending.some(({ id }) => !deferred?.has(id));
  const showRetry =
    !busy && pending.length > 0 && captureRuleWorkspace(projectId) !== null;
  const exclusion =
    includeExclusion && proposal.status === "rejected" ? (
      <RememberExclusionSection
        key={JSON.stringify([projectId, proposal.revisionId])}
        projectId={projectId}
        proposal={proposal}
        catalog={catalog}
        reapply={reapply}
      />
    ) : null;
  if (!shown && !done && !busy && !showRetry) return exclusion;

  const rememberSection = (
    <section
      className="space-y-1.5 rounded border border-border px-2 py-1.5 text-xs"
      data-testid="codex-remember-rule"
      aria-label={t("codex.rememberRule.title")}
    >
      {shown && state && target && (
        <div className="space-y-1" data-testid="codex-remember-rule-offer">
          <h4 className="font-medium text-muted-foreground">
            {t("codex.rememberRule.title")}
          </h4>
          <p>
            {state.kind === "replace"
              ? t("codex.rememberRule.replaceBody", {
                  surface: target.surface,
                  previous: previousName,
                })
              : t("codex.rememberRule.body", {
                  surface: target.surface,
                  name: target.name,
                })}
          </p>
          <button
            type="button"
            className="rounded border border-input px-2 py-1 hover:bg-muted disabled:opacity-40"
            disabled={busy}
            onClick={() => void remember()}
            data-testid="codex-remember-rule-button"
          >
            {t(
              state.kind === "replace"
                ? "codex.rememberRule.replace"
                : "codex.rememberRule.learn",
            )}
          </button>
        </div>
      )}
      {busy && (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="codex-remember-rule-busy"
        >
          {t("codex.learnedRules.busy")}
        </p>
      )}
      {!busy && done && (
        <ReapplyResult
          summary={done}
          doneKey="codex.rememberRule.done"
          testId="codex-remember-rule-done"
          reasonTestIdPrefix="codex-remember-rule-not-fixed-"
        />
      )}
      {showRetry && (
        <div
          role={hasFailure ? "alert" : undefined}
          className="flex items-center justify-between gap-2"
          data-testid={hasFailure ? "codex-remember-rule-failed" : undefined}
        >
          {hasFailure && <span>{t("codex.rememberRule.failed")}</span>}
          <button
            type="button"
            className="shrink-0 rounded px-1.5 py-0.5 text-primary hover:bg-primary/10 disabled:opacity-40"
            disabled={busy}
            onClick={() => void reapply(pending)}
          >
            {t("codex.rememberRule.retry")}
          </button>
        </div>
      )}
    </section>
  );
  return (
    <>
      {exclusion}
      {rememberSection}
    </>
  );
}
