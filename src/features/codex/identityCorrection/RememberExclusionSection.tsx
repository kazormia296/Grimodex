import { useEffect, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  useCodexStructureExtractionStore,
  type CodexEntityReviewProposal,
  type CodexStructureCatalogSnapshot,
} from "../codexStructureExtractionStore";
import {
  createIdentityCorrectionRule,
  listIdentityCorrectionRules,
  type IdentityCorrectionRuleRevisionRow,
} from "../identityCorrectionApi";
import { captureRuleWorkspace } from "../reviewWorkspace";
import {
  captureReapplyScope,
  useReapplyBusy,
  useReapplyLedgerStore,
  type PendingReapply,
} from "./reapplyLedgerStore";
import { surfaceInEvidence } from "./rememberRule";
import {
  hasSurfaceLinkRule,
  isSurfaceLinkRuleConflict,
} from "./surfaceLinkRule";

interface RememberExclusionSectionProps {
  readonly projectId: string;
  readonly proposal: CodexEntityReviewProposal;
  readonly catalog: CodexStructureCatalogSnapshot | null | undefined;
  readonly reapply: (
    entries: readonly PendingReapply[],
    isCurrent: () => boolean,
  ) => Promise<void>;
}

function exclusionTarget(
  proposal: CodexEntityReviewProposal,
  catalog: RememberExclusionSectionProps["catalog"],
) {
  const binding = proposal.proposal.payload.binding;
  const surface = proposal.originSurface;
  if (
    proposal.status !== "rejected" ||
    proposal.application ||
    !proposal.revisionId ||
    binding.kind !== "bind-existing" ||
    !surface ||
    !surfaceInEvidence(proposal, surface)
  ) {
    return null;
  }
  const entry = catalog?.entities.find(({ ref }) => ref === binding.entityRef);
  return entry?.sourceKey
    ? {
        entryId: entry.sourceKey,
        surface,
        name: entry.name,
      }
    : null;
}

export function RememberExclusionSection({
  projectId,
  proposal,
  catalog,
  reapply,
}: RememberExclusionSectionProps) {
  const { t } = useTranslation();
  const target = exclusionTarget(proposal, catalog);
  const scope = useCodexStructureExtractionStore((state) => state.projection);
  const { busy } = useReapplyBusy(projectId);
  const [rules, setRules] = useState<
    IdentityCorrectionRuleRevisionRow[] | null
  >(null);
  const [reload, requestReload] = useReducer((n: number) => n + 1, 0);
  const entryId = target?.entryId;
  const surface = target?.surface;

  useEffect(() => {
    if (!entryId || !surface || busy) return;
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
  }, [busy, entryId, projectId, reload, surface]);

  if (!target || !rules) return null;
  const isRemembered = hasSurfaceLinkRule(rules, "cannot-link-surface", target);
  const hasPositive = hasSurfaceLinkRule(rules, "must-link-surface", target);

  const stillShown = () => {
    const { projection, selectedProposalId } =
      useCodexStructureExtractionStore.getState();
    if (
      !scope ||
      !projection ||
      projection.projectId !== projectId ||
      projection.runId !== scope.runId ||
      projection.openRevision !== scope.openRevision ||
      projection.workspacePath !== scope.workspacePath ||
      selectedProposalId !== proposal.proposalId
    ) {
      return false;
    }
    const latest = projection.proposals.find(
      (row) => row.proposalId === proposal.proposalId,
    );
    if (!latest || latest.revisionId !== proposal.revisionId) return false;
    const pair = exclusionTarget(latest, projection.catalog);
    return pair?.surface === target.surface && pair.entryId === target.entryId;
  };

  const remember = async () => {
    const ledger = useReapplyLedgerStore.getState();
    const workspace = captureReapplyScope(projectId);
    if (workspace && ledger.busy[workspace.key]) return;
    const isCurrent = captureRuleWorkspace(projectId);
    if (!isCurrent || !workspace || !stillShown()) return requestReload();
    ledger.setBusy(workspace.key, true);
    let queued: PendingReapply | undefined;
    try {
      const fresh = await listIdentityCorrectionRules(projectId);
      if (!isCurrent() || !stillShown()) return;
      setRules(fresh);
      if (
        hasSurfaceLinkRule(fresh, "cannot-link-surface", target) ||
        hasSurfaceLinkRule(fresh, "must-link-surface", target)
      )
        return;
      const written = await createIdentityCorrectionRule(projectId, {
        kind: "cannot-link-surface",
        scopeKind: "any",
        surfaceText: target.surface,
        entryId: target.entryId,
      });
      if (isCurrent()) setRules([...fresh, written]);
      await ledger.add(workspace, written.id, "learn");
      queued = { id: written.id, kind: "learn" };
    } catch (error) {
      if (!isCurrent()) return;
      if (
        String(error).includes(
          "IDENTITY_CORRECTION_CANNOT_LINK_SURFACE_DUPLICATE",
        )
      ) {
        return;
      }
      toast.error(
        t(
          isSurfaceLinkRuleConflict(error)
            ? "codex.rememberExclusion.positiveConflict"
            : "common.error",
        ),
      );
    } finally {
      if (!queued || !isCurrent()) ledger.setBusy(workspace.key, false);
    }
    if (queued && isCurrent()) await reapply([queued], isCurrent);
  };

  return (
    <section
      className="space-y-1.5 rounded border border-border px-2 py-1.5 text-xs"
      data-testid="codex-remember-exclusion"
      aria-label={t("codex.rememberExclusion.title")}
    >
      <h4 className="font-medium text-muted-foreground">
        {t("codex.rememberExclusion.title")}
      </h4>
      {hasPositive ? (
        <p>{t("codex.rememberExclusion.positiveConflict")}</p>
      ) : isRemembered ? (
        <p>{t("codex.rememberExclusion.remembered", target)}</p>
      ) : (
        <>
          <p>{t("codex.rememberExclusion.body", target)}</p>
          <button
            type="button"
            className="rounded border border-input px-2 py-1 hover:bg-muted disabled:opacity-40"
            disabled={busy}
            onClick={() => void remember()}
            data-testid="codex-remember-exclusion-button"
          >
            {t("codex.rememberRule.learn")}
          </button>
        </>
      )}
    </section>
  );
}
