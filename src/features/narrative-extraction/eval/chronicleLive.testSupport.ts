import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  CITATION_ID_OBSERVATION_EVIDENCE_MODE,
  LEGACY_OBSERVATION_EVIDENCE_MODE,
  type ObservationEvidenceMode,
} from "@/application/narrative-extraction/aiTasks/citationIdObservation";
import {
  liveModel,
  liveRequestConditions,
  type OpenRouterResponse,
  type runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import { validateNarrativeEvalCase } from "./caseSchema";
import {
  loadNarrativeEvalSuite,
  narrativeEvalSuiteIdFromEnv,
} from "./narrativeEvalSuite";
import type { NarrativeEvalCaseV1 } from "./types";

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

function reasoningEffort(): "minimal" | "low" | "medium" | "high" {
  const value = process.env.OPENROUTER_REASONING_EFFORT ?? "medium";
  if (!["minimal", "low", "medium", "high"].includes(value)) {
    throw new Error(`Unsupported OPENROUTER_REASONING_EFFORT: ${value}`);
  }
  return value as "minimal" | "low" | "medium" | "high";
}

export function evidenceModeFromEnv(): ObservationEvidenceMode {
  const value =
    process.env.NARRATIVE_EVAL_EVIDENCE_MODE ??
    CITATION_ID_OBSERVATION_EVIDENCE_MODE;
  if (
    value !== CITATION_ID_OBSERVATION_EVIDENCE_MODE &&
    value !== LEGACY_OBSERVATION_EVIDENCE_MODE
  ) {
    throw new Error(`Unsupported NARRATIVE_EVAL_EVIDENCE_MODE: ${value}`);
  }
  return value;
}

export async function loadMicroCases(): Promise<NarrativeEvalCaseV1[]> {
  const source = await readFile(
    path.join(repoRoot, "evals/narrative/cases/chronicle-micro-v1.yaml"),
    "utf8",
  );
  const corpus = yaml.load(source) as { cases?: unknown[] };
  const cases = (corpus.cases ?? []).map((candidate) => {
    const result = validateNarrativeEvalCase(candidate);
    if (!result.ok) {
      throw new Error(
        `Invalid live case: ${result.diagnostics
          .map((diagnostic) => diagnostic.code)
          .join(", ")}`,
      );
    }
    return result.value;
  });
  return selectCases(cases);
}

export async function loadProductionCases() {
  const suite = await loadNarrativeEvalSuite({
    repoRoot,
    suiteId: narrativeEvalSuiteIdFromEnv(),
  });
  return { suite, cases: selectCases([...suite.cases]) };
}

function selectCases(cases: NarrativeEvalCaseV1[]) {
  const requestedCaseId = process.env.NARRATIVE_EVAL_CASE_ID;
  const selected = requestedCaseId
    ? cases.filter((entry) => entry.id === requestedCaseId)
    : cases;
  if (requestedCaseId && selected.length !== 1) {
    throw new Error(`Unknown NARRATIVE_EVAL_CASE_ID: ${requestedCaseId}`);
  }
  const rawLimit = process.env.NARRATIVE_EVAL_LIMIT;
  if (!rawLimit) return selected;
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("NARRATIVE_EVAL_LIMIT must be a positive integer");
  }
  return selected.slice(0, limit);
}

// 一回の測定では全段の送信設定を固定し、記録には実際の body から条件だけを残す。
export function chronicleLiveRun(apiKey?: string) {
  const model = liveModel();
  const effort = reasoningEffort();
  const header: {
    comparisonNote: string;
    requestConditions: ReturnType<typeof liveRequestConditions> | null;
  } = {
    comparisonNote: "送信の条件を製品に合わせる前の結果とは、そのまま比べない",
    requestConditions: null,
  };
  function request(
    input: string | readonly { content: string }[],
    fallback = "",
  ) {
    const prompt = typeof input === "string" ? input : input[0]?.content;
    let raw: { response: OpenRouterResponse; elapsedMs: number } | undefined;
    const args: Parameters<typeof runLiveSingleShot> = [
      typeof prompt === "string" ? prompt : fallback,
      {
        send: {
          apiKey,
          model,
          reasoning: { effort },
          onRawExchange: ({ request, response, elapsedMs }) => {
            header.requestConditions = liveRequestConditions(request);
            raw = { response, elapsedMs };
          },
        },
      },
    ];
    return {
      args,
      get raw() {
        return raw;
      },
    };
  }
  return { model, effort, header, request };
}
