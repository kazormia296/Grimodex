import {
  decideCodexAiVisibility,
  type CodexResolutionState,
  type CodexTextForAi,
} from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import { canIncludeResolvedCodexContext } from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import { unreadableSummaryMark } from "@/../electron/shared/summaryReadSafety";
import type { SceneTimeIndex } from "@/../electron/shared/readDomain/features/codex/context/sceneTimeIndex";
import type { CodexEntryPhase } from "@/../electron/shared/readDomain/db/schema";
import type {
  ChronicleExtractionBudget,
  ChronicleExtractionContextDropReason,
  ChronicleExtractionContextEntry,
  ChronicleExtractionContextPlan,
  ChronicleExtractionContextPlanEntry,
  ChronicleExtractionMentionKind,
} from "./chronicleExtractionContextPlanTypes";

export interface PlanChronicleExtractionContextInput {
  readonly entries: readonly ChronicleExtractionContextEntry[];
  readonly phases: readonly CodexEntryPhase[];
  readonly sceneId: string | null | undefined;
  readonly sceneTimeIndex: SceneTimeIndex;
  readonly resolutionMode: CodexResolutionState;
  /** 本文から見つけた名指し。項目 ID から見つかった種類へ。空の配列は名指し無し。 */
  readonly bodyMentions: ReadonlyMap<
    string,
    readonly ChronicleExtractionMentionKind[]
  >;
  readonly budget: ChronicleExtractionBudget;
}

interface Candidate {
  readonly entry: ChronicleExtractionContextEntry;
  readonly kind: ChronicleExtractionMentionKind;
  readonly text: CodexTextForAi;
}

const MENTION_RANK: Readonly<Record<ChronicleExtractionMentionKind, number>> = {
  name: 0,
  alias: 1,
};

/**
 * 年表の抽出に渡す Codex の文の計画を立てる。純関数で、読み書きも送信もしない。
 *
 * 門は次の順に通す。1) 渡された行に無い名指し、2) Chat と同じ AI 除外の判定
 * （decideCodexAiVisibility）、3) Phase 解決後の mode で本文の名指しの契機が通るか、
 * 4) 1 項目の字数の上限、5) 項目数の上限。上限より前に門を通すので、落ちた理由は門の理由になる。
 * 切ることはせず、上限を超えた項目は丸ごと落とす。
 */
export function planChronicleExtractionContext(
  input: PlanChronicleExtractionContextInput,
): ChronicleExtractionContextPlan {
  assertBudget(input.budget);
  const dropped: Record<ChronicleExtractionContextDropReason, number> = {
    hidden: 0,
    "mode-not-triggered": 0,
    "entry-not-provided": 0,
    "over-char-budget": 0,
    "over-entry-budget": 0,
  };
  const entriesById = new Map(
    input.entries.map((entry) => [entry.id, entry] as const),
  );
  // 計画の出力に文は入らない。適用した Phase の ID を得るために includeExposure を立てる。
  const visibility = decideCodexAiVisibility({
    entries: input.entries,
    phases: input.phases,
    sceneId: input.sceneId,
    sceneTimeIndex: input.sceneTimeIndex,
    resolutionMode: input.resolutionMode,
    includeExposure: true,
  });

  const candidates: Candidate[] = [];
  for (const [entryId, kinds] of input.bodyMentions) {
    if (kinds.length === 0) continue;
    const entry = entriesById.get(entryId);
    if (!entry) {
      dropped["entry-not-provided"] += 1;
      continue;
    }
    const text = visibility.texts.get(entryId);
    if (visibility.hidden.has(entryId) || !text) {
      dropped.hidden += 1;
      continue;
    }
    // 基の mode ではなく、Phase 解決後の mode で判定する。
    if (!canIncludeResolvedCodexContext(text.mode, "current-mention")) {
      dropped["mode-not-triggered"] += 1;
      continue;
    }
    candidates.push({
      entry,
      kind: kinds.includes("name") ? "name" : "alias",
      text,
    });
  }
  candidates.sort(compareCandidates);

  const included: ChronicleExtractionContextPlanEntry[] = [];
  for (const candidate of candidates) {
    const charCount = charCountOf(candidate.text);
    if (charCount > input.budget.maxCharsPerEntry) {
      dropped["over-char-budget"] += 1;
      continue;
    }
    if (included.length >= input.budget.maxEntries) {
      dropped["over-entry-budget"] += 1;
      continue;
    }
    included.push({
      entryId: candidate.entry.id,
      reason: "current-mention",
      mentionKind: candidate.kind,
      mode: candidate.text.mode,
      appliedPhaseIds: [...(candidate.text.appliedPhaseIds ?? [])],
      charCount,
    });
  }
  return { included, dropped };
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    MENTION_RANK[a.kind] - MENTION_RANK[b.kind] ||
    compareText(a.entry.name, b.entry.name) ||
    compareText(a.entry.id, b.entry.id)
  );
}

/** UTF-16 の符号単位の順。地域の設定に依らず、同じ入力から同じ並びになる。 */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function charCountOf(text: CodexTextForAi): number {
  // 計画時には言語が未定なので、長い方の印で数える。
  const summary = text.summaryUnreadable
    ? unreadableSummaryMark("en")
    : (text.summary ?? "");
  return summary.length + text.content.length;
}

function assertBudget(budget: ChronicleExtractionBudget): void {
  for (const [name, value] of [
    ["maxEntries", budget.maxEntries],
    ["maxCharsPerEntry", budget.maxCharsPerEntry],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
  }
}
