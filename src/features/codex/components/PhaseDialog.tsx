import { useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { SceneSelector } from "./SceneSelector";
import { AnimatedOverlay } from "@/components/ui/animated-overlay";
import { useTreeStore } from "@/features/tree/treeStore";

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

  const [label, setLabel] = useState(phase?.label ?? "");
  const nodes = useTreeStore((s) => s.nodes);
  // The saved anchor may no longer be a choice (the scene was deleted or archived,
  // or it is not in the reading order). Keeping it would let the Phase be saved
  // without choosing a scene again, with the anchor still lost (DR-MP4-46).
  const savedAnchorId = phase?.anchorNodeId ?? null;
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
  const [anchorNodeId, setAnchorNodeId] = useState<string | null>(
    savedAnchorMissing ? null : savedAnchorId,
  );

  // AI 露出設定: 空文字は「デフォルト維持」(override しない)
  const [aiExposureValue, setAiExposureValue] = useState<string>(
    phase?.contextModeOverride ?? "",
  );

  // Override fields: チェックで有効化
  const [summaryEnabled, setSummaryEnabled] = useState(
    phase?.summaryOverride != null,
  );
  const [summaryValue, setSummaryValue] = useState(
    phase?.summaryOverride ?? "",
  );
  const [contentEnabled, setContentEnabled] = useState(
    phase?.contentOverride != null,
  );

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
      const summaryOverride = summaryEnabled ? summaryValue.trim() || "" : null;
      const seedContent = () =>
        resolveCurrentContent?.(anchorNodeId, phase?.id) ?? null;
      if (isEditing) {
        // `phase` は開いた時点の写し。本文と概要はここで変えた時だけ送り、開いて
        // いる間に別の欄が保存した文を古い値で戻さない（無い欄は保存先が保つ）。
        const summaryChanged =
          summaryEnabled !== (phase.summaryOverride != null) ||
          (summaryEnabled && summaryValue !== phase.summaryOverride);
        const latest = usePhaseStore
          .getState()
          .phasesByEntry[phase.entryId]?.find((p) => p.id === phase.id);
        // 本文の上書きを足す時も、先に誰かが書いていればそれを残す。
        const contentChanged =
          contentEnabled !== (phase.contentOverride != null) &&
          !(contentEnabled && latest?.contentOverride != null);
        await updatePhase(phase.id, {
          ...data,
          ...(summaryChanged ? { summaryOverride } : {}),
          ...(contentChanged
            ? { contentOverride: contentEnabled ? seedContent() : null }
            : {}),
        });
      } else {
        await createPhase({
          entryId,
          ...data,
          summaryOverride,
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
              onChange={(e) => setLabel(e.target.value)}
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
              onChange={setAnchorNodeId}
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
              onChange={(e) => setAiExposureValue(e.target.value)}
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
                    onChange={(e) => setSummaryEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-primary"
                  />
                  <span className="text-xs font-medium">
                    {t("phase.summary")}
                  </span>
                </label>
                {summaryEnabled && (
                  <textarea
                    value={summaryValue}
                    onChange={(e) => setSummaryValue(e.target.value)}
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
                    onChange={(e) => setContentEnabled(e.target.checked)}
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
