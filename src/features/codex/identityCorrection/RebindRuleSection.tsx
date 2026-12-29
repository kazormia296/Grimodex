import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  rebindCodexStructureProposal,
  refreshCodexStructureReviewAfterRuleReapply,
} from "../codexStructureExtractionApi";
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
  rebindRuleTarget,
  rebindSceneChoice,
  rebindWholeChoice,
} from "./rebindRule";
import {
  hasSurfaceLinkRule,
  isSurfaceLinkRuleConflict,
} from "./surfaceLinkRule";

export interface RebindRuleSectionProps {
  readonly proposal: CodexEntityReviewProposal;
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
  readonly projectId: string;
}

type Mode = "proposal" | "whole" | "scene";

type Done =
  | { readonly kind: "fixed"; readonly summary: ReapplySummary }
  | { readonly kind: "next"; readonly name: string };

/**
 * 確認画面の提案の詳細の、「規則で結んだ」の表示と結び先の選び直し。
 * - この提案だけ：作者の版を足す（規則は変えない。次の解析では規則の結び先に戻る）。
 * - 覚えた規則も直す（作品全体）：規則を新しい結び先へ置き換えて当て直す（作者の版は足さない）。
 * - この場面だけ例外にする：その場面の例外の規則を作る（置き換える）。根拠の場面が 1 つの提案は
 *   当て直して結び直し、複数の場面に出る提案は規則だけ作って次の解析から効かせる。
 * 押した時にもう一度規則を読み、選べる形が変わっていれば何も書かずに区画を更新する。
 */
export default function RebindRuleSection({
  proposal,
  catalog,
  projectId,
}: RebindRuleSectionProps) {
  const { t } = useTranslation();
  const target = useMemo(
    () => rebindRuleTarget(proposal, catalog),
    [proposal, catalog],
  );
  const existingEntryIds = useMemo(
    () => new Set((catalog?.entities ?? []).map((entity) => entity.sourceKey)),
    [catalog],
  );
  const [open, setOpen] = useState(false);
  const [newRef, setNewRef] = useState("");
  const [mode, setMode] = useState<Mode>("proposal");
  const [sceneId, setSceneId] = useState("");
  const [rules, setRules] = useState<
    IdentityCorrectionRuleRevisionRow[] | null
  >(null);
  const [done, setDone] = useState<Done | null>(null);
  const busy = useReapplyLedgerStore((state) => state.busy[projectId] === true);
  // 「この提案だけ」の保存中（当て直しの実行中の印とは別。保存の応答前に押し直せないようにする）。
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const locked = busy || saving;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [reload, requestReload] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void listIdentityCorrectionRules(projectId).then(
      (rows) => {
        if (!cancelled) setRules(rows);
      },
      () => {
        if (!cancelled) setRules(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, projectId, reload]);

  const openForm = () => {
    if (!target) return;
    setDone(null);
    setNewRef(target.candidates[0]?.ref ?? "");
    setMode("proposal");
    setSceneId(target.scenes[0]?.id ?? "");
    setRules(null);
    setOpen(true);
  };
  const closeForm = () => setOpen(false);

  const candidate = target?.candidates.find((item) => item.ref === newRef);
  const whole =
    target && candidate && rules
      ? rebindWholeChoice(rules, target, candidate.entryId, existingEntryIds)
      : null;
  const scene =
    target && candidate && rules && sceneId
      ? rebindSceneChoice(rules, target, candidate.entryId, sceneId)
      : null;
  // 選べない形に切り替わった時は、この提案だけに戻す。
  const effectiveMode: Mode =
    mode === "whole" && !whole
      ? "proposal"
      : mode === "scene" && !scene
        ? "proposal"
        : mode;

  // 今、画面に見えている規則の形（送信時に読み直した形と比べる）。
  const shown =
    effectiveMode === "whole"
      ? whole
      : effectiveMode === "scene"
        ? scene
        : null;

  const submit = useCallback(async () => {
    if (!target || !candidate) return;
    if (effectiveMode === "proposal") {
      if (savingRef.current) return;
      savingRef.current = true;
      setSaving(true);
      try {
        const saved = await rebindCodexStructureProposal({
          proposalId: proposal.proposalId,
          entityRef: candidate.ref,
        });
        // false は、待つ間に作業場が替わって保存しなかった（知らせず、フォームも閉じない）。
        if (saved !== false && mounted.current) closeForm();
      } catch {
        toast.error(
          t("codex.structureReview.entityReview.resolveBindingFailed"),
        );
      } finally {
        savingRef.current = false;
        if (mounted.current) setSaving(false);
      }
      return;
    }
    const ledger = useReapplyLedgerStore.getState();
    if (ledger.busy[projectId]) return;
    const isCurrent = captureRuleWorkspace(projectId);
    if (!isCurrent) return requestReload();
    const workspace = captureWorkspaceWriteScope(projectId);
    // 規則を読む前に印を立て、二重に押せないようにする。
    ledger.setBusy(projectId, true);
    setDone(null);
    let queued: PendingReapply | undefined;
    try {
      const fresh = await listIdentityCorrectionRules(projectId);
      if (!isCurrent()) return;
      if (
        hasSurfaceLinkRule(fresh, "cannot-link-surface", {
          surface: target.surface,
          entryId: candidate.entryId,
        })
      ) {
        toast.error(t("codex.rememberExclusion.negativeConflict"));
        return;
      }
      const choice =
        effectiveMode === "whole"
          ? rebindWholeChoice(
              fresh,
              target,
              candidate.entryId,
              existingEntryIds,
            )
          : rebindSceneChoice(fresh, target, candidate.entryId, sceneId);
      if (
        !choice ||
        !shown ||
        choice.previousRevisionId !== shown.previousRevisionId ||
        ("immediate" in choice &&
          "immediate" in shown &&
          choice.immediate !== shown.immediate)
      ) {
        // 表示中の形と違う（作る↔置き換える、置き換え先の版、すぐ結び直すか）。黙って別の規則を書かず、
        // 選べる形を更新するだけにする。
        if (mounted.current) setRules(fresh);
        return;
      }
      const fields: IdentityCorrectionRuleFields =
        effectiveMode === "whole"
          ? {
              kind: "must-link-surface",
              scopeKind: "any",
              surfaceText: target.surface,
              entryId: candidate.entryId,
            }
          : {
              kind: "must-link-surface",
              scopeKind: "exact",
              scopeSceneId: sceneId,
              surfaceText: target.surface,
              entryId: candidate.entryId,
            };
      const previous = choice.previousRevisionId;
      const written = previous
        ? await supersedeIdentityCorrectionRule(projectId, previous, fields)
        : await createIdentityCorrectionRule(projectId, fields);
      if ("immediate" in choice && !choice.immediate) {
        // 複数の場面に出る提案：今の確認待ちは変えず、次の解析から効く。
        if (isCurrent() && mounted.current) {
          setDone({ kind: "next", name: candidate.name });
          closeForm();
        }
        return;
      }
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
      if (!isCurrent() && mounted.current) requestReload();
    }
    if (!isCurrent()) return;
    const { summaries, failed, reloadFailed } = await reapplyRuleRevisions(
      projectId,
      [queued],
      { refreshReview: refreshCodexStructureReviewAfterRuleReapply, isCurrent },
    );
    if (!reloadFailed && !isCurrent()) {
      if (mounted.current) requestReload();
      return;
    }
    if (!failed && reloadFailed) {
      toast.warning(t("codex.rememberRule.reloadFailed"));
    }
    if (mounted.current) {
      if (!failed && summaries.learn) {
        setDone({ kind: "fixed", summary: summaries.learn });
      }
      closeForm();
    }
  }, [
    candidate,
    effectiveMode,
    existingEntryIds,
    projectId,
    proposal.proposalId,
    sceneId,
    shown,
    t,
    target,
  ]);

  if (!target && !done) return null;

  return (
    <section
      className="space-y-1.5 rounded border border-border px-2 py-1.5 text-xs"
      data-testid="codex-rebind-rule"
      aria-label={t("codex.rebindRule.badge")}
    >
      {target && (
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="rounded bg-muted px-1.5 py-0.5 font-medium text-muted-foreground"
            data-testid="codex-rebind-rule-badge"
          >
            {t("codex.rebindRule.badge")}
          </span>
          <span data-testid="codex-rebind-rule-target">
            {t("codex.rebindRule.target", { name: target.currentName })}
          </span>
          {!open && (
            <button
              type="button"
              className="rounded border border-input px-2 py-1 hover:bg-muted disabled:opacity-40"
              disabled={locked}
              onClick={openForm}
              data-testid="codex-rebind-rule-open"
            >
              {t("codex.rebindRule.reselect")}
            </button>
          )}
        </div>
      )}
      {target && open && (
        <div className="space-y-1.5" data-testid="codex-rebind-rule-form">
          <label className="flex items-center gap-2">
            <span className="text-muted-foreground">
              {t("codex.rebindRule.newTarget")}
            </span>
            <select
              className="rounded border border-input bg-background px-1.5 py-1"
              value={newRef}
              disabled={locked}
              onChange={(event) => setNewRef(event.target.value)}
              data-testid="codex-rebind-rule-select"
            >
              {target.candidates.map((item) => (
                <option key={item.ref} value={item.ref}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <div className="space-y-1" role="radiogroup">
            <label className="flex flex-col gap-0.5">
              <span className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`rebind-mode-${proposal.proposalId}`}
                  checked={effectiveMode === "proposal"}
                  disabled={locked}
                  onChange={() => setMode("proposal")}
                  data-testid="codex-rebind-rule-mode-proposal"
                />
                {t("codex.rebindRule.onlyThis")}
              </span>
              {effectiveMode === "proposal" && (
                <span className="pl-5 text-muted-foreground">
                  {t("codex.rebindRule.onlyThisHint")}
                </span>
              )}
            </label>
            {whole && (
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`rebind-mode-${proposal.proposalId}`}
                  checked={effectiveMode === "whole"}
                  disabled={locked}
                  onChange={() => setMode("whole")}
                  data-testid="codex-rebind-rule-mode-whole"
                />
                {t("codex.rebindRule.whole")}
              </label>
            )}
            {target.scenes.length > 0 && scene && (
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`rebind-mode-${proposal.proposalId}`}
                  checked={effectiveMode === "scene"}
                  disabled={locked}
                  onChange={() => setMode("scene")}
                  data-testid="codex-rebind-rule-mode-scene"
                />
                {t("codex.rebindRule.scene")}
                <select
                  className="rounded border border-input bg-background px-1.5 py-0.5"
                  value={sceneId}
                  disabled={locked}
                  onChange={(event) => {
                    setSceneId(event.target.value);
                    setMode("scene");
                  }}
                  data-testid="codex-rebind-rule-scene-select"
                >
                  {target.scenes.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded border border-input px-2 py-1 hover:bg-muted disabled:opacity-40"
              disabled={locked || !candidate}
              onClick={() => void submit()}
              data-testid="codex-rebind-rule-submit"
            >
              {t("codex.rebindRule.submit")}
            </button>
            <button
              type="button"
              className="rounded px-2 py-1 text-muted-foreground hover:bg-muted disabled:opacity-40"
              disabled={locked}
              onClick={closeForm}
              data-testid="codex-rebind-rule-cancel"
            >
              {t("codex.rebindRule.cancel")}
            </button>
          </div>
        </div>
      )}
      {busy && (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="codex-rebind-rule-busy"
        >
          {t("codex.learnedRules.busy")}
        </p>
      )}
      {!busy && done?.kind === "fixed" && (
        <ReapplyResult
          summary={done.summary}
          doneKey="codex.rememberRule.done"
          testId="codex-rebind-rule-done"
          reasonTestIdPrefix="codex-rebind-rule-not-fixed-"
        />
      )}
      {!busy && done?.kind === "next" && (
        <p role="status" data-testid="codex-rebind-rule-next">
          {t("codex.rebindRule.nextAnalysis", { name: done.name })}
        </p>
      )}
    </section>
  );
}
