import { canIncludeResolvedCodexContext } from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import type { readForeshadowReviewFields } from "@/../electron/shared/readDomain/features/foreshadow/readRows";
import {
  parseForeshadowReviewResponse,
  type ForeshadowReviewCandidate,
  type ForeshadowReviewDropReason,
} from "@/features/foreshadow/extraction/foreshadowReviewInput";
import type { Sha256Digest } from "@/features/narrative-extraction/source/types";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts";
import {
  FORESHADOW_REVIEW_PROMPT_VERSION,
  FORESHADOW_REVIEW_RESPONSE_VERSION,
} from "@/prompts/reviewPromptVersions";
import type { WorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { D4_SEND_LIMITS, capLimitsFor } from "../d4SendLimits";
import type { D4GateReason, D4SendPort } from "./d4SendContract";
import { isWholeJsonText } from "./d4ReplyClosure";
import { blockNarrativeAiTask } from "./narrativeAiTaskGuard";

export interface ForeshadowReviewInput {
  readonly language: "ja" | "en";
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly sourceRef: string;
    readonly title: string;
    readonly orderIndex: number;
    readonly bodyText: string;
  }[];
  readonly existingForeshadows: readonly (Readonly<
    ReturnType<typeof readForeshadowReviewFields>
  > & {
    readonly excludedFromAi?: boolean | null;
  })[];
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

export interface ForeshadowReviewDeps {
  readonly send: D4SendPort;
  readonly recheck: () => Promise<Sha256Digest | null>;
  readonly workspace: {
    readonly capture: () => WorkspaceIdentity | null;
    readonly isCurrent: (identity: WorkspaceIdentity) => boolean;
  };
}

export type ForeshadowReviewResult =
  | { readonly ok: true; readonly outcome: "no-targets" }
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
      readonly candidates: readonly ForeshadowReviewCandidate[];
      readonly dropped: readonly {
        readonly index: number;
        readonly reason: ForeshadowReviewDropReason;
      }[];
      readonly sentEntries: readonly {
        readonly id: string;
        readonly name: string;
        readonly mode: string;
      }[];
      readonly sentForeshadowIds: readonly string[];
      readonly counts: ForeshadowReviewInput["counts"];
      readonly promptVersion: typeof FORESHADOW_REVIEW_PROMPT_VERSION;
      readonly responseVersion: typeof FORESHADOW_REVIEW_RESPONSE_VERSION;
      readonly maxCandidates: 14 | 20;
      readonly atCandidateLimit: boolean;
    };

export async function runForeshadowReviewExtractionCore(
  input: ForeshadowReviewInput,
  deps: ForeshadowReviewDeps,
): Promise<ForeshadowReviewResult> {
  const identity = deps.workspace.capture();
  if (!identity) return { ok: false, reason: "no-workspace" };
  if (blockNarrativeAiTask()) return { ok: false, reason: "blocked" };
  if (!input.scenes.length) return { ok: false, reason: "no-scenes" };

  const visible = input.existingForeshadows.filter(
    ({ excludedFromAi }) => excludedFromAi === false,
  );
  if (!visible.length) return { ok: true, outcome: "no-targets" };

  // 空の場面は指示文にも出ないため、回収先にも使わない。
  const refs = new Map(
    input.scenes
      .filter((scene) => scene.bodyText.trim())
      .map(({ sceneId, sourceRef }) => [sceneId, sourceRef]),
  );
  const existingForeshadows = visible.map(
    ({
      id,
      title,
      intent,
      payoffSceneId,
      payoffFromPos: from,
      payoffToPos: to,
      payoffConfirmed: confirmed,
    }) => {
      const sourceRef = payoffSceneId && refs.get(payoffSceneId);
      const payoff = sourceRef ? { sourceRef, from, to, confirmed } : null;
      return { id, title, intent, payoff };
    },
  );
  const totalChars =
    input.scenes.reduce((sum, scene) => sum + scene.bodyText.length, 0) +
    existingForeshadows.reduce((sum, { title, intent, payoff }) => {
      const chars = payoff
        ? [payoff.sourceRef, payoff.from, payoff.to, payoff.confirmed].join("")
            .length
        : 0;
      return sum + title.length + (intent?.length ?? 0) + chars;
    }, 0) +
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

  await ensurePromptsForLanguage(input.language);
  const prompt = getPromptCatalog(
    input.language,
  ).foreshadow.buildForeshadowReviewExtractionPrompt({
    scenes: input.scenes.map(({ sourceRef, title, orderIndex, bodyText }) => ({
      sourceRef,
      title,
      orderIndex,
      bodyText,
    })),
    existingForeshadows,
    codexEntries: input.codexEntries.map(
      ({ id, name, summary, summaryUnreadable, content, details }) => ({
        id,
        name,
        summary: summaryUnreadable ? input.unreadableMark : summary,
        content,
        details: details.map(({ label, value }) => ({ label, value })),
      }),
    ),
    customInstruction: input.customInstruction,
    responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
    maxCandidates,
  });

  // 送信の後に入力を読み直さない。返事の照合と結果に使う値は、送る前に控える。
  const sources = new Map(
    input.scenes.map(({ sourceRef, sceneId }) => [sourceRef, sceneId]),
  );
  const sentForeshadowIds = existingForeshadows.map(({ id }) => id);
  const existingForeshadowIds = new Set(sentForeshadowIds);
  const entryIds = new Set(input.codexEntries.map(({ id }) => id));
  const sentEntries = input.codexEntries.map(({ id, name, mode }) => ({
    id,
    name,
    mode,
  }));
  const counts = {
    droppedEntries: input.counts.droppedEntries,
    detailsExcluded: input.counts.detailsExcluded,
  };

  let digest: Sha256Digest | null;
  try {
    digest = await deps.recheck();
    if (digest === null) return { ok: false, reason: "invalid-input" };
  } catch {
    return { ok: false, reason: "recheck-failed" };
  }
  if (digest !== input.planDigest || !deps.workspace.isCurrent(identity))
    return { ok: false, reason: "changed" };
  // 再判定の await の後で方針が止まっていれば、送らずに最初の判定と同じ理由で返す。
  if (blockNarrativeAiTask()) return { ok: false, reason: "blocked" };

  const sent = await deps.send({
    instruction: prompt,
    role: "foreshadow_audit_chapter",
  });
  if (!sent.ok)
    return {
      ok: false,
      reason: sent.kind === "refused" ? "send-refused" : "send-failed",
    };
  if (!isWholeJsonText(sent.body)) return { ok: false, reason: "truncated" };
  const parsed = parseForeshadowReviewResponse(sent.body, {
    sources,
    existingForeshadowIds,
    entryIds,
  });
  if (!parsed.ok)
    return { ok: false, reason: "invalid-response", detail: parsed.reason };
  return {
    ok: true,
    outcome: parsed.outcome,
    candidates: parsed.candidates,
    dropped: parsed.dropped,
    sentEntries,
    sentForeshadowIds,
    counts,
    promptVersion: FORESHADOW_REVIEW_PROMPT_VERSION,
    responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
    maxCandidates,
    atCandidateLimit:
      parsed.candidates.length + parsed.dropped.length === maxCandidates,
  };
}
