import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { toast } from "sonner";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { SceneSelector } from "./SceneSelector";
import { phaseSummaryText, sameSummaryText } from "./phaseSummaryText";
import { AnimatedOverlay } from "@/components/ui/animated-overlay";
import { useTreeStore } from "@/features/tree/treeStore";

/** この窓で触った項目の下書きと、触った時点の保存値。 */
interface Draft<V, B = V> {
  value: V;
  base: B;
}

function useDraft<V, B = V>() {
  const [draft, setDraft] = useState<Draft<V, B> | null>(null);
  const change = (value: V, stored: B) =>
    setDraft((prev) => ({ value, base: prev ? prev.base : stored }));
  return [draft, change, setDraft] as const;
}

interface PhaseDialogProps {
  entryId: string;
  phase?: CodexEntryPhase | null;
  onClose: () => void;
  /** Resolve the inherited Content at the anchor selected for a new Phase. */
  resolveCurrentContent?: (
    anchorNodeId: string,
    targetPhaseId?: string,
  ) => string;
  /**
   * Existing detail overrides already attached to this Phase (spec §18).
   * Allows saving a Detail-only Phase that has no summary/content/AI override.
   */
  existingDetailOverrideCount?: number;
  /**
   * Which scenes can be chosen as the anchor (the ones in the reading order: the
   * resolver only places a Phase on those). Without it every scene is listed.
   */
  isSelectableAnchor?: (nodeId: string) => boolean;
}

export function PhaseDialog({
  entryId,
  phase,
  onClose,
  resolveCurrentContent,
  existingDetailOverrideCount = 0,
  isSelectableAnchor,
}: PhaseDialogProps) {
  const { t } = useTranslation();
  const createPhase = usePhaseStore((s) => s.createPhase);
  const updatePhase = usePhaseStore((s) => s.updatePhase);

  const isEditing = phase != null;

  // 保存されている今の値（`phase` は開いた時点の写し）。触っていない項目はこれを
  // 表示し、開いている間の変更（AI への出し方の hidden を含む）に追従する。
  const current =
    usePhaseStore((s) =>
      phase
        ? s.phasesByEntry[phase.entryId]?.find((p) => p.id === phase.id)
        : undefined,
    ) ?? phase;
  const storedLabel = current?.label ?? "";
  const rawSummary = current?.summaryOverride ?? null;
  const storedSummary = useMemo(
    () => ({ raw: rawSummary, text: phaseSummaryText(rawSummary) }),
    [rawSummary],
  );
  const storedContent = current?.contentOverride ?? null;
  const storedExposure = current?.contextModeOverride ?? null;

  const [labelDraft, changeLabel] = useDraft<string>();
  const label = labelDraft?.value ?? storedLabel;

  const nodes = useTreeStore((s) => s.nodes);
  // The saved anchor may no longer be a choice (the scene was deleted or archived,
  // or it is not in the reading order). Keeping it would let the Phase be saved
  // without choosing a scene again, with the anchor still lost (DR-MP4-46).
  const savedAnchorId = current?.anchorNodeId ?? null;
  // `nodes.length > 0`: while the tree is not loaded nothing can be told missing.
  const savedAnchorMissing =
    savedAnchorId !== null &&
    nodes.length > 0 &&
    !nodes.some(
      (n) =>
        n.id === savedAnchorId &&
        n.nodeType === "scene" &&
        (isSelectableAnchor ? isSelectableAnchor(n.id) : true),
    );
  const [anchorDraft, changeAnchor] = useDraft<string | null>();
  const anchorNodeId = anchorDraft
    ? anchorDraft.value
    : savedAnchorMissing
      ? null
      : savedAnchorId;

  // AI 露出設定: 空文字は「デフォルト維持」(override しない)
  const [exposureDraft, changeExposure] = useDraft<string, string | null>();
  const aiExposureValue = exposureDraft?.value ?? storedExposure ?? "";

  // Override fields: チェックで有効化
  const [summaryDraft, changeSummary, setSummaryDraft] = useDraft<
    { enabled: boolean; text: string },
    typeof storedSummary
  >();
  const latestSummary = useRef(summaryDraft);
  latestSummary.current = summaryDraft;
  const summaryUnconfirmed = useRef(false);
  const summaryEnabled = summaryDraft
    ? summaryDraft.value.enabled
    : storedSummary.text !== null;
  const summaryValue = summaryDraft?.value.text ?? storedSummary.text ?? "";
  const [contentDraft, changeContent] = useDraft<boolean, string | null>();
  const contentEnabled = contentDraft?.value ?? storedContent !== null;

  const [isSubmitting, setIsSubmitting] = useState(false);

  const hasOverride =
    summaryEnabled ||
    contentEnabled ||
    aiExposureValue !== "" ||
    existingDetailOverrideCount > 0;
  const canSubmit = Boolean(label.trim() && anchorNodeId && hasOverride);

  const handleSubmit = async () => {
    if (!canSubmit || !anchorNodeId) return;
    setIsSubmitting(true);
    try {
      const data = {
        label: label.trim(),
        anchorNodeId,
        contextModeOverride: aiExposureValue === "" ? null : aiExposureValue,
      };
      const summaryOverride = () =>
        summaryEnabled ? summaryValue.trim() || "" : null;
      const seedContent = () =>
        resolveCurrentContent?.(anchorNodeId, phase?.id) ?? null;
      if (isEditing) {
        const list = usePhaseStore.getState().phasesByEntry[phase.entryId];
        // 一覧にあるのに行が無ければ削除されている。開いた時の写しで比べて書かない。
        const row = list ? list.find((p) => p.id === phase.id) : phase;
        if (!row) {
          toast.error(t("phase.updateMissing"));
          return;
        }
        const changed: Parameters<typeof updatePhase>[1] = {};
        let overwrites = false;
        // 触った項目だけを送る。今の値と同じなら送らず、触った後にほかでも
        // 変わっていれば上書きしない。版そのものは比べない（開いている間に本文の
        // 遅延保存が着くのは普通の順）。
        const take = <K extends keyof typeof changed>(
          key: K,
          draft: { base: unknown } | null,
          next: () => NonNullable<(typeof changed)[K]> | null,
        ) => {
          if (!draft) return;
          const value = next();
          if (value === row[key]) return;
          if (row[key] !== draft.base) overwrites = true;
          else changed[key] = value as (typeof changed)[K];
        };
        take("label", labelDraft, () => data.label);
        take("anchorNodeId", anchorDraft, () => data.anchorNodeId);
        take(
          "contextModeOverride",
          exposureDraft,
          () => data.contextModeOverride,
        );
        if (summaryDraft) {
          const currentText =
            row.summaryOverride === storedSummary.raw
              ? storedSummary.text
              : phaseSummaryText(row.summaryOverride);
          const input = summaryEnabled ? summaryValue : null;
          // 変更判定は trim 前。書く必要がある時だけ保存行同士の競合も調べる。
          if (
            sameSummaryText(summaryDraft.base.text, input) ||
            sameSummaryText(currentText, input) ||
            sameSummaryText(currentText, summaryOverride())
          ) {
            if (summaryUnconfirmed.current) overwrites = true;
          } else if (row.summaryOverride !== summaryDraft.base.raw)
            overwrites = true;
          else changed.summaryOverride = summaryOverride();
        }
        // 本文の上書きを足す時、先に誰かが書いていればそれを残す。
        take("contentOverride", contentDraft, () =>
          contentEnabled ? (row.contentOverride ?? seedContent()) : null,
        );
        if (overwrites) {
          toast.error(t("phase.editConflict"));
          return;
        }
        // 保存できなければ（store が知らせる）、打った内容を残して窓を閉じない。
        if (Object.keys(changed).length > 0) {
          const sent = changed.summaryOverride;
          if (sent !== undefined) summaryUnconfirmed.current = true;
          if (!(await updatePhase(phase.id, changed))) return;
          summaryUnconfirmed.current = false;
          if (latestSummary.current !== summaryDraft) {
            // 確定待ちの打ち直しは窓に残し、送った文を次の比較の土台にする。
            if (sent !== undefined) {
              setSummaryDraft(
                (draft) =>
                  draft && { ...draft, base: { raw: sent, text: sent } },
              );
            }
            return;
          }
        }
      } else {
        await createPhase({
          entryId,
          ...data,
          summaryOverride: summaryOverride(),
          contentOverride: contentEnabled ? seedContent() : null,
        });
      }
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AnimatedOverlay
      open
      onClose={onClose}
      className="w-[420px] rounded-lg border border-border bg-background shadow-xl"
      backdropClassName="bg-black/40"
    >
      <>
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold">
            {isEditing ? t("phase.editTitle") : t("phase.addTitle")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-muted-foreground hover:bg-accent"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="space-y-4 px-4 py-4">
          {/* Label */}
          <div>
            <label className="mb-1 block text-xs font-medium">
              {t("phase.labelField")}{" "}
              <span className="text-destructive">*</span>
            </label>
            <input
              type="text"
              value={label}
              onChange={(e) => changeLabel(e.target.value, storedLabel)}
              className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
              placeholder={t("phase.labelPlaceholder")}
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
            />
          </div>

          {/* Anchor scene */}
          <div>
            <label className="mb-1 block text-xs font-medium">
              {t("phase.anchorScene")}{" "}
              <span className="text-destructive">*</span>
            </label>
            <SceneSelector
              value={anchorNodeId}
              onChange={(id) => changeAnchor(id, savedAnchorId)}
              filter={
                isSelectableAnchor ? (n) => isSelectableAnchor(n.id) : undefined
              }
            />
            {savedAnchorMissing && anchorNodeId === null && (
              <p
                data-testid="phase-dialog-anchor-missing"
                className="mt-1 text-[11px] text-destructive"
              >
                {t("phase.anchorSceneMissing")}
              </p>
            )}
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t("phase.anchorSceneDesc")}
            </p>
          </div>

          {/* AI 露出設定 (primary gate) */}
          <div data-testid="phase-dialog-ai-exposure">
            <p className="mb-2 text-xs font-medium text-muted-foreground">
              ─── {t("phase.aiExposureSection")} ───
            </p>
            <label className="mb-1 block text-xs font-medium">
              {t("phase.aiExposureLabel")}
            </label>
            <select
              data-testid="phase-dialog-ai-exposure-select"
              value={aiExposureValue}
              onChange={(e) => changeExposure(e.target.value, storedExposure)}
              className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
            >
              <option value="">{t("phase.aiExposureDefault")}</option>
              <option value="always">{t("phase.aiExposureAlways")}</option>
              <option value="mentioned">
                {t("phase.aiExposureMentioned")}
              </option>
              <option value="suppress">{t("phase.aiExposureSuppress")}</option>
              <option value="hidden">{t("phase.aiExposureHidden")}</option>
            </select>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              {t("phase.aiExposureHint")}
            </p>
          </div>

          {/* Override fields */}
          <div data-testid="phase-dialog-overrides">
            <p className="mb-2 text-xs font-medium text-muted-foreground">
              ─── {t("phase.overrideFields")} ───
            </p>
            <div className="space-y-3">
              {/* Summary */}
              <div>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={summaryEnabled}
                    onChange={(e) =>
                      changeSummary(
                        { enabled: e.target.checked, text: summaryValue },
                        storedSummary,
                      )
                    }
                    className="h-3.5 w-3.5 rounded accent-primary"
                  />
                  <span className="text-xs font-medium">
                    {t("phase.summary")}
                  </span>
                </label>
                {summaryEnabled && (
                  <textarea
                    value={summaryValue}
                    onChange={(e) =>
                      changeSummary(
                        { enabled: true, text: e.target.value },
                        storedSummary,
                      )
                    }
                    rows={2}
                    className="mt-1.5 w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                    placeholder={t("phase.summaryPlaceholder")}
                  />
                )}
              </div>

              {/* Content */}
              <div>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={contentEnabled}
                    onChange={(e) =>
                      changeContent(e.target.checked, storedContent)
                    }
                    className="h-3.5 w-3.5 rounded accent-primary"
                  />
                  <span className="text-xs font-medium">
                    {t("phase.content")}
                  </span>
                </label>
                {contentEnabled && (
                  <p className="mt-1.5 rounded-md bg-muted/50 px-2 py-1.5 text-xs text-muted-foreground">
                    {t("phase.contentNote")}
                  </p>
                )}
              </div>
            </div>

            {!hasOverride && (
              <p className="mt-2 text-[11px] text-destructive">
                {t("phase.overrideRequired")}
              </p>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit || isSubmitting}
            className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {isSubmitting ? t("phase.saving") : t("common.save")}
          </button>
        </div>
      </>
    </AnimatedOverlay>
  );
}
