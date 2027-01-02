/**
 * Billed OpenRouter migration baseline.
 *
 * Run explicitly with an ephemeral environment credential:
 *   OPENROUTER_API_KEY=... OPENROUTER_MODEL=openai/gpt-6-luna \
 *     pnpm eval:narrative:live
 *
 * This exercises the current production legacy Prompt/Parser. It records a
 * baseline only and cannot certify the new Narrative Extraction pipeline.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  liveApiKey,
  runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import {
  chronicleLiveRun,
  loadMicroCases,
  repoRoot,
} from "./chronicleLive.testSupport";
import { runLegacyChronicleLiveBaseline } from "./liveRunner";

const KEY = liveApiKey();
const describeLive = KEY ? describe : describe.skip;

describeLive("Chronicle legacy OpenRouter baseline", () => {
  it(
    "measures isolated Human Gold cases once and writes credential-free replay artifacts",
    async () => {
      const cases = await loadMicroCases();
      const { model, effort, request, header } = chronicleLiveRun(KEY);
      const runId = `chronicle-legacy-${new Date()
        .toISOString()
        .replace(/[:.]/g, "-")}`;
      const report = await runLegacyChronicleLiveBaseline(
        cases,
        async (prompt) => {
          const dispatch = request(prompt);
          const response = await runLiveSingleShot(...dispatch.args);
          const { raw } = dispatch;
          if (!raw) throw new Error("OpenRouter raw exchange was not captured");
          if (!raw.response.model) {
            throw new Error(
              "OpenRouter response omitted resolved model identity",
            );
          }
          if (typeof raw.response.usage?.cost !== "number") {
            throw new Error("OpenRouter response omitted usage cost");
          }
          return {
            rawText: response.text,
            provider: raw.response.provider ?? "openrouter",
            requestedModel: model,
            resolvedModel: raw.response.model,
            reasoningEffort: effort,
            inputTokens: response.tokensIn ?? 0,
            outputTokens: response.tokensOut ?? 0,
            runtimeMs: raw.elapsedMs,
            costUsd: raw.response.usage.cost,
          };
        },
        { runId },
      );

      const artifactRoot = path.join(
        repoRoot,
        ".artifacts",
        "narrative-eval",
        runId,
      );
      const replayRoot = path.join(artifactRoot, "replays");
      await mkdir(replayRoot, { recursive: true });
      await Promise.all(
        report.cases.map((entry) =>
          writeFile(
            path.join(replayRoot, `${entry.caseId}.json`),
            `${JSON.stringify({ ...header, ...entry.replay }, null, 2)}\n`,
            "utf8",
          ),
        ),
      );
      await writeFile(
        path.join(artifactRoot, "report.json"),
        `${JSON.stringify({ ...header, ...report }, null, 2)}\n`,
        "utf8",
      );

      console.info(
        JSON.stringify({
          artifactRoot,
          ...header,
          certificationEligible: report.certificationEligible,
          summary: report.summary,
        }),
      );
      expect(report.summary.measured).toBe(cases.length);
      expect(report.certificationEligible).toBe(false);
    },
    15 * 60 * 1000,
  );
});
