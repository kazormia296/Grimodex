import { isUnknownPhaseOverride } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import type { CodexEntry } from "./api";
import { isCodexContextModeHiddenFromAi } from "./context/codexVisibilityPolicy";
import type { CodexEntryPhase } from "./phaseApi";

// AI に渡りにくい順。指定なし（mentioned）は mentioned と同じ順位にする。
type Rank = 1 | 2 | 3 | 4;
const MODE_BY_RANK = {
  1: "always",
  2: "mentioned",
  3: "suppress",
  4: "hidden",
} as const;

function baseRank(contextMode: string): Rank {
  if (isCodexContextModeHiddenFromAi(contextMode)) return 4;
  if (contextMode === "suppress") return 3;
  return contextMode === "always" ? 1 : 2;
}

// 値の無い段階と hidden の段階は数えない。
function phaseRank(mode: string | null): Rank | null {
  if (mode === null || mode === "hidden") return null;
  return isUnknownPhaseOverride(mode) ? 4 : baseRank(mode);
}

/** 基本と段階のうち AI に渡りにくい方の順位。複製と取り込みは、この 1 つで決める。 */
function mostRestrictiveRank(
  entry: Pick<CodexEntry, "contextMode">,
  phases: readonly Pick<CodexEntryPhase, "contextModeOverride">[],
): Rank {
  let rank = baseRank(entry.contextMode);
  for (const phase of phases) {
    const next = phaseRank(phase.contextModeOverride);
    if (next !== null && next > rank) rank = next;
  }
  return rank;
}

/** 複製で写す設定。always と指定なし（mentioned）は写さず、指定なしのまま作る。 */
export function copiedContextSettings(
  entry: Pick<CodexEntry, "contextMode" | "childrenBudget">,
  phases: readonly Pick<CodexEntryPhase, "contextModeOverride">[],
) {
  const settings: {
    contextMode?: "hidden" | "suppress";
    childrenBudget?: "none";
  } = {};
  if (entry.childrenBudget === "none") settings.childrenBudget = "none";
  const rank = mostRestrictiveRank(entry, phases);
  if (rank === 4) settings.contextMode = "hidden";
  else if (rank === 3) settings.contextMode = "suppress";
  return settings;
}

/**
 * 作品間の取り込みで写す基本値。段階で AI に渡りにくくなる時だけ変え、
 * 段階の無い項目は基本の値をそのまま写す（always もそのまま写る）。
 */
export function copiedImportContextMode(
  entry: Pick<CodexEntry, "contextMode">,
  phases: readonly Pick<CodexEntryPhase, "contextModeOverride">[],
): string {
  const rank = mostRestrictiveRank(entry, phases);
  if (rank >= 3) return MODE_BY_RANK[rank];
  // 基本が always で、段階の mentioned が上げた時だけ mentioned にする。
  if (rank === 2 && baseRank(entry.contextMode) === 1) return "mentioned";
  return entry.contextMode;
}
