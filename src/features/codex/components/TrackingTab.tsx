import { lazy, Suspense } from "react";
import type { CodexContextMode } from "@/db/schema";
import { isCodexIdentityCorrectionUiEnabled } from "../identityCorrection/codexIdentityCorrectionUiFlag";
import { ContextModeSelector } from "./ContextModeSelector";
import { ExcludedAliasesField } from "./ExcludedAliasesField";
import { ReadingsField } from "./ReadingsField";
import type { ReadingMap } from "../reading";

const LearnedRulesSection = lazy(
  () => import("../identityCorrection/LearnedRulesSection"),
);

interface TrackingTabProps {
  contextMode: CodexContextMode;
  excludedAliases: string[];
  excludedAliasValues?: unknown[] | null;
  /** 読み対象の表記一覧 = [name, ...aliases]。 */
  surfaces: string[];
  readings: ReadingMap;
  onContextModeChange: (mode: CodexContextMode) => void;
  onExcludedAliasesChange: (excluded: unknown[]) => void;
  onReadingsChange: (next: ReadingMap) => void;
  onEstimateReadings: () => void;
  estimatingReadings: boolean;
  /** hidden（AI に秘匿）の項目は読みの AI 推定を使えない。 */
  estimateBlockedHidden?: boolean;
  /** Readings are a Japanese-project feature; tracking controls remain universal. */
  showReadings: boolean;
  /** 覚えた規則の一覧（撤回）に使う。旗が閉じている間は出さない。 */
  projectId?: string;
  entryId?: string;
}

export function TrackingTab({
  contextMode,
  excludedAliases,
  excludedAliasValues,
  surfaces,
  readings,
  onContextModeChange,
  onExcludedAliasesChange,
  onReadingsChange,
  onEstimateReadings,
  estimatingReadings,
  estimateBlockedHidden = false,
  showReadings,
  projectId,
  entryId,
}: TrackingTabProps) {
  return (
    <div className="space-y-3">
      <ContextModeSelector value={contextMode} onChange={onContextModeChange} />
      {showReadings && (
        <ReadingsField
          surfaces={surfaces}
          readings={readings}
          onChange={onReadingsChange}
          onEstimate={onEstimateReadings}
          estimating={estimatingReadings}
          estimateBlockedHidden={estimateBlockedHidden}
        />
      )}
      <ExcludedAliasesField
        excludedAliases={excludedAliases}
        values={excludedAliasValues === null ? [] : excludedAliasValues}
        onChange={onExcludedAliasesChange}
      />
      {projectId && entryId && isCodexIdentityCorrectionUiEnabled() && (
        <Suspense fallback={null}>
          <LearnedRulesSection projectId={projectId} entryId={entryId} />
        </Suspense>
      )}
    </div>
  );
}
