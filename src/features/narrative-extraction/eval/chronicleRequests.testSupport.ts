import {
  runObservationExtractionTask,
  type ObservationExtractionSend,
} from "@/application/narrative-extraction/aiTasks/runObservationExtractionTask";
import { runEventSynthesisTask } from "@/application/narrative-extraction/aiTasks/runEventSynthesisTask";
import type { RequestCase } from "@/features/ai-verification/requestCase.testSupport";
import { proposeEvents } from "@/features/chronicle/extractEventsApi";
import {
  chronicleLiveRun,
  evidenceModeFromEnv,
  loadMicroCases,
  loadProductionCases,
} from "./chronicleLive.testSupport";
import { prepareLegacyChronicleEvalCase } from "./legacyChronicleAdapter";
import {
  prepareObservationEvalCase,
  runProductionObservationExtraction,
} from "./observationAdapter";
import {
  prepareProductionChronicleEvalCase,
  runProductionChroniclePipeline,
} from "./productionChronicleAdapter";

const observationReply = '{"observations":[]}';
const synthesisReply =
  '{"clusterRef":"cluster-0001","resolution":"unresolved","events":[]}';

// live 側が実際に差し込む send の入力を取り、HTTP 呼び出しは照合側で行う。
async function captureLiveArgs(
  run: (send: ObservationExtractionSend) => Promise<unknown>,
  reply: string,
  fallback?: string,
) {
  const live = chronicleLiveRun();
  const requests: Awaited<ReturnType<RequestCase["live"]>>[] = [];
  await run(async (messages) => {
    requests.push(live.request(messages, fallback).args);
    return { text: reply };
  });
  if (requests.length !== 1) throw new Error("Expected one Chronicle request");
  return requests[0]!;
}

async function observationInput() {
  return prepareObservationEvalCase((await loadMicroCases())[0]!, {
    evidenceMode: evidenceModeFromEnv(),
  });
}

async function productionInput() {
  const { cases } = await loadProductionCases();
  return prepareProductionChronicleEvalCase(cases[0]!, {
    evidenceMode: evidenceModeFromEnv(),
  });
}

// 観測の返答は実際の窓の引用 ID に結び、製品と live の両方でパーサを通す。
export async function productionObservationReply(
  input?: Awaited<ReturnType<typeof productionInput>>,
) {
  const prepared = input ?? (await productionInput());
  const alias = prepared.evidenceSpanCatalogBinding?.aliases[0]?.alias;
  if (!alias) throw new Error("年表の観測に必要な引用 ID がありません");
  return JSON.stringify({
    observations: [
      {
        localId: "obs",
        evidenceRefs: [alias],
        assertion: { attribution: "narrator", narrativeFrame: "story-world" },
        payload: {
          predicate: prepared.windows[0]!.text,
          actuality: "actual",
          participants: [],
          temporalExpressions: [],
          durationKind: "instant",
        },
      },
    ],
  });
}

async function productionStage(
  synthesis: boolean,
  send?: ObservationExtractionSend,
) {
  const prepared = await productionInput();
  return runProductionChroniclePipeline(prepared, {
    observeWithAi: async (input) => {
      if (!synthesis) return runObservationExtractionTask({ ...input, send });
      return runObservationExtractionTask({
        ...input,
        send: async () => ({
          text: await productionObservationReply(prepared),
        }),
      });
    },
    synthesizeWithAi: (input) => runEventSynthesisTask({ ...input, send }),
  });
}

export const chronicleRequests: RequestCase[] = [
  {
    file: "chronicleLegacy.live.test.ts",
    surface: "chronicle_extract",
    experimentalEffort: true,
    reply: '{"events":[]}',
    product: async () => {
      const input = (await loadMicroCases())[0]!;
      return proposeEvents({
        scenes: input.documents
          .filter((doc) => input.coverage.includedDocumentIds.includes(doc.id))
          .map(({ id, title, text }, orderIndex) => ({
            sceneId: id,
            title,
            bodyText: text,
            orderIndex,
          })),
        existingTitles: [],
      });
    },
    live: async () => {
      const prepared = await prepareLegacyChronicleEvalCase(
        (await loadMicroCases())[0]!,
      );
      return chronicleLiveRun().request(prepared.prompt).args;
    },
  },
  {
    file: "chronicleObservation.live.test.ts",
    surface: "narrative_observation_extract",
    experimentalEffort: true,
    reply: observationReply,
    product: async () => {
      const prepared = await observationInput();
      return runObservationExtractionTask({
        windows: prepared.windows,
        projectId: `narrative-eval:${prepared.evalCase.id}`,
        evidenceMode: prepared.evidenceMode,
        evidenceSpanCatalogBinding: prepared.evidenceSpanCatalogBinding,
        repairOnFailure: false,
      });
    },
    live: async () => {
      const prepared = await observationInput();
      return captureLiveArgs(
        (send) => runProductionObservationExtraction(prepared, send),
        observationReply,
        prepared.prompt,
      );
    },
  },
  ...[false, true].map((synthesis): RequestCase => {
    const reply = synthesis ? synthesisReply : observationReply;
    return {
      file: "chronicleProduction.live.test.ts",
      surface: synthesis
        ? "narrative_event_synthesize"
        : "narrative_observation_extract",
      experimentalEffort: true,
      reply,
      product: () => productionStage(synthesis),
      live: () =>
        captureLiveArgs((send) => productionStage(synthesis, send), reply),
    };
  }),
];
