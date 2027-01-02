/**
 * Billed OpenRouter observation-path live eval.
 *
 * Run explicitly with an ephemeral environment credential:
 *   OPENROUTER_API_KEY=... OPENROUTER_MODEL=openai/gpt-6-luna \
 *     pnpm eval:narrative:observation:live
 *
 * Exercises production `runObservationExtractionTask` prompt/parser.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  liveApiKey,
  liveModel,
  runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import {
  CITATION_ID_OBSERVATION_EVIDENCE_MODE,
  type ObservationEvidenceMode,
} from "@/application/narrative-extraction/aiTasks/citationIdObservation";
import {
  chronicleLiveRun,
  evidenceModeFromEnv,
  loadMicroCases,
  repoRoot,
} from "./chronicleLive.testSupport";
import {
  CITATION_ID_OBSERVATION_CHRONICLE_EVAL_VERSIONS,
  OBSERVATION_CHRONICLE_EVAL_VERSIONS,
  prepareObservationEvalCase,
  runProductionObservationExtraction,
} from "./observationAdapter";
import type { NarrativeEvalVersions } from "./replay";

vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({
    apiVariant: undefined,
    model: liveModel(),
    provider: "openrouter",
    endpointId: undefined,
  }),
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({ projectId: "narrative-eval-live" }),
  },
}));

const KEY = liveApiKey();
const describeLive = KEY ? describe : describe.skip;

interface ObservationLiveCaseReport {
  readonly caseId: string;
  readonly evidenceMode: ObservationEvidenceMode;
  readonly receiptMode: ObservationEvidenceMode;
  readonly versions: NarrativeEvalVersions;
  readonly parseStatus: "parsed" | "invalid";
  readonly observationCount: number;
  readonly evidenceQuotesExact: boolean;
  readonly unknownSourceRefsRejected: boolean;
  readonly passed: boolean;
  readonly criticalViolations: unknown;
  readonly usage: {
    readonly inputTokens: number | undefined;
    readonly outputTokens: number | undefined;
    readonly costUsd: number | undefined;
    readonly runtimeMs: number;
    readonly resolvedModel: string | undefined;
  } | null;
  readonly rawTextDigestLength: number;
}

describeLive("Chronicle observation OpenRouter live eval", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it(
    "runs production observation extraction and asserts parse + exact evidence",
    async () => {
      const cases = await loadMicroCases();
      const evidenceMode = evidenceModeFromEnv();
      const { request, header } = chronicleLiveRun(KEY);
      const runId = `chronicle-observation-${new Date()
        .toISOString()
        .replace(/[:.]/g, "-")}`;
      const artifactRoot = path.join(
        repoRoot,
        ".artifacts",
        "narrative-eval",
        runId,
      );
      await mkdir(artifactRoot, { recursive: true });

      const caseReports: ObservationLiveCaseReport[] = [];
      for (const evalCase of cases) {
        const prepared = await prepareObservationEvalCase(evalCase, {
          evidenceMode,
        });
        let capturedRaw = "";
        let rawExchange: ReturnType<typeof request>["raw"];

        const { evaluation, observations } =
          await runProductionObservationExtraction(
            prepared,
            async (messages) => {
              const dispatch = request(messages, prepared.prompt);
              const response = await runLiveSingleShot(...dispatch.args);
              rawExchange = dispatch.raw;
              capturedRaw = response.text;
              return {
                text: response.text,
                inputTokens: response.tokensIn ?? 0,
                outputTokens: response.tokensOut ?? 0,
              };
            },
          );

        expect(evaluation.parseStatus).toBe("parsed");
        expect(evaluation.unknownSourceRefsRejected).toBe(true);
        for (const observation of observations) {
          for (const evidence of observation.evidence) {
            const haystack =
              prepared.textBySourceRef.get(evidence.sourceRef) ?? "";
            expect(haystack.includes(evidence.quote)).toBe(true);
            expect(prepared.allowedSourceRefs.has(evidence.sourceRef)).toBe(
              true,
            );
          }
        }

        caseReports.push({
          caseId: evalCase.id,
          evidenceMode: prepared.evidenceMode,
          receiptMode: prepared.evidenceMode,
          versions: prepared.versions,
          parseStatus: evaluation.parseStatus,
          observationCount: observations.length,
          evidenceQuotesExact: evaluation.evidenceQuotesExact,
          unknownSourceRefsRejected: evaluation.unknownSourceRefsRejected,
          passed: evaluation.passed,
          criticalViolations: evaluation.criticalViolations,
          usage: rawExchange
            ? {
                inputTokens: rawExchange.response.usage?.prompt_tokens,
                outputTokens: rawExchange.response.usage?.completion_tokens,
                costUsd: rawExchange.response.usage?.cost,
                runtimeMs: rawExchange.elapsedMs,
                resolvedModel: rawExchange.response.model,
              }
            : null,
          rawTextDigestLength: capturedRaw.length,
        });
      }

      await writeFile(
        path.join(artifactRoot, "report.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            ...header,
            runId,
            mode: "chronicle-observation-live",
            evidenceMode,
            receiptMode: evidenceMode,
            versions:
              evidenceMode === CITATION_ID_OBSERVATION_EVIDENCE_MODE
                ? CITATION_ID_OBSERVATION_CHRONICLE_EVAL_VERSIONS
                : OBSERVATION_CHRONICLE_EVAL_VERSIONS,
            certificationEligible: false,
            cases: caseReports,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      console.info(
        JSON.stringify({
          artifactRoot,
          ...header,
          measured: caseReports.length,
          passed: caseReports.filter((entry) => entry.passed).length,
        }),
      );
      expect(caseReports.length).toBe(cases.length);
    },
    15 * 60 * 1000,
  );
});
