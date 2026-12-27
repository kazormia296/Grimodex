import { canIncludeResolvedCodexContext } from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import {
  parsePlotReviewResponse,
  type PlotReviewCandidate,
  type PlotReviewDropReason,
} from "@/features/plot-threads/extraction/plotReviewInput";
import type { Sha256Digest } from "@/features/narrative-extraction/source/types";
import {
  ensurePromptsForLanguage,
  englishPromptsPending,
  getPromptCatalog,
} from "@/prompts";
import {
  PLOT_REVIEW_PROMPT_VERSION,
  PLOT_REVIEW_RESPONSE_VERSION,
} from "@/prompts/reviewPromptVersions";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { D4_SEND_LIMITS, capLimitsFor } from "../d4SendLimits";
import type { D4GateReason, D4SendPort } from "./d4SendContract";
import { isWholeJsonText } from "./d4ReplyClosure";
import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";

export interface PlotReviewInput {
  readonly language: "ja" | "en";
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly sourceRef: string;
    readonly title: string;
    readonly orderIndex: number;
    readonly bodyText: string;
  }[];
  readonly existingThreadNames: readonly string[];
  readonly codexEntries: readonly {
    readonly id: string;
    readonly name: string;
    readonly summary: string | null;
    readonly summaryUnreadable: boolean;
    readonly content: string;
    readonly mode: string;
    readonly details: readonly {
      readonly label: string;
      readonly value: string;
    }[];
  }[];
  readonly customInstruction: string;
  readonly planDigest: Sha256Digest;
  readonly counts: {
    readonly droppedEntries: number;
    readonly detailsExcluded: number;
  };
  readonly unreadableMark: string;
  readonly capsMaxOutputTokens: number | null | undefined;
}

export interface PlotReviewDeps {
  readonly send: D4SendPort;
  readonly recheck: () => Promise<Sha256Digest>;
  readonly workspace: {
    readonly capture: () => WorkspaceIdentity | null;
    readonly isCurrent: (identity: WorkspaceIdentity) => boolean;
  };
}

export type PlotReviewResult =
  | {
      readonly ok: false;
      readonly reason: D4GateReason;
      readonly detail?: string;
      readonly estimate?: {
        readonly scenes: number;
        readonly totalChars: number;
      };
    }
  | {
      readonly ok: true;
      readonly outcome: "no-candidates" | "all-dropped" | "accepted";
      readonly candidates: readonly PlotReviewCandidate[];
      readonly dropped: readonly {
        readonly index: number;
        readonly reason: PlotReviewDropReason;
      }[];
      readonly sentEntries: readonly {
        readonly id: string;
        readonly name: string;
        readonly mode: string;
      }[];
      readonly counts: PlotReviewInput["counts"];
      readonly promptVersion: string;
      readonly responseVersion: string;
      readonly maxCandidates: 14 | 20;
      readonly atCandidateLimit: boolean;
    };

export async function runPlotReviewExtractionCore(
  input: PlotReviewInput,
  deps: PlotReviewDeps,
): Promise<PlotReviewResult> {
  const identity = deps.workspace.capture();
  if (!identity) return { ok: false, reason: "no-workspace" };
  if (blockNarrativeAiTask()) return { ok: false, reason: "blocked" };
  if (!input.scenes.length) return { ok: false, reason: "no-scenes" };

  const totalChars =
    input.scenes.reduce((sum, scene) => sum + scene.bodyText.length, 0) +
    input.codexEntries.reduce(
      (sum, entry) =>
        sum +
        (entry.summaryUnreadable
          ? input.unreadableMark.length
          : (entry.summary?.length ?? 0)) +
        entry.content.length +
        entry.details.reduce(
          (detailSum, detail) => detailSum + detail.value.length,
          0,
        ),
      0,
    ) +
    input.existingThreadNames.reduce((sum, name) => sum + name.length, 0) +
    input.customInstruction.length;
  const estimate = { scenes: input.scenes.length, totalChars };
  if (
    estimate.scenes > D4_SEND_LIMITS.maxScenes ||
    totalChars > D4_SEND_LIMITS.maxTotalChars
  )
    return { ok: false, reason: "over-estimate", estimate };

  const caps = capLimitsFor(input.capsMaxOutputTokens);
  if (caps.kind === "undecided") return { ok: false, reason: "undecided-band" };
  const maxCandidates = caps.maxCandidates;
  if (
    input.codexEntries.some(
      ({ mode }) => !canIncludeResolvedCodexContext(mode, "current-mention"),
    )
  )
    return { ok: false, reason: "invalid-input" };
  if (
    input.codexEntries.length > D4_SEND_LIMITS.maxEntries ||
    input.codexEntries.some(
      (entry) =>
        (entry.summaryUnreadable
          ? input.unreadableMark.length
          : (entry.summary?.length ?? 0)) +
          entry.content.length +
          entry.details.reduce((sum, detail) => sum + detail.value.length, 0) >
        D4_SEND_LIMITS.maxCharsPerEntry,
    )
  )
    return { ok: false, reason: "invalid-input" };

  if (englishPromptsPending(input.language))
    await ensurePromptsForLanguage(input.language);
  const prompt = getPromptCatalog(
    input.language,
  ).plotThread.buildPlotReviewExtractionPrompt({
    scenes: input.scenes.map(({ sourceRef, title, orderIndex, bodyText }) => ({
      sourceRef,
      title,
      orderIndex,
      bodyText,
    })),
    existingThreadNames: input.existingThreadNames,
    codexEntries: input.codexEntries.map(
      ({ id, name, summary, summaryUnreadable, content, details }) => ({
        id,
        name,
        summary: summaryUnreadable ? input.unreadableMark : summary,
        content,
        details,
      }),
    ),
    customInstruction: input.customInstruction,
    responseVersion: PLOT_REVIEW_RESPONSE_VERSION,
    maxCandidates,
  });

  let digest: Sha256Digest;
  try {
    digest = await deps.recheck();
  } catch {
    return { ok: false, reason: "recheck-failed" };
  }
  if (digest !== input.planDigest || !deps.workspace.isCurrent(identity))
    return { ok: false, reason: "changed" };
  // 再判定の await の後で方針が止まっていれば、送らずに最初の判定と同じ理由で返す。
  if (blockNarrativeAiTask()) return { ok: false, reason: "blocked" };

  const sent = await deps.send({
    instruction: prompt,
    role: "plot_thread_propose",
  });
  if (!sent.ok)
    return {
      ok: false,
      reason: sent.kind === "refused" ? "send-refused" : "send-failed",
    };
  if (!isWholeJsonText(sent.body)) return { ok: false, reason: "truncated" };
  const sources = new Map(
    input.scenes.map(({ sourceRef, sceneId }) => [sourceRef, sceneId]),
  );
  const entryIds = new Set(input.codexEntries.map(({ id }) => id));
  const parsed = parsePlotReviewResponse(sent.body, {
    sources,
    entryIds,
    existingThreadNames: input.existingThreadNames,
  });
  if (!parsed.ok)
    return { ok: false, reason: "invalid-response", detail: parsed.reason };
  return {
    ok: true,
    outcome: parsed.outcome,
    candidates: parsed.candidates,
    dropped: parsed.dropped,
    sentEntries: input.codexEntries.map(({ id, name, mode }) => ({
      id,
      name,
      mode,
    })),
    counts: input.counts,
    promptVersion: PLOT_REVIEW_PROMPT_VERSION,
    responseVersion: PLOT_REVIEW_RESPONSE_VERSION,
    maxCandidates,
    atCandidateLimit:
      parsed.candidates.length + parsed.dropped.length === maxCandidates,
  };
}
