import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { maybeRunSummarization } from "@/application/chat/chatSummarization";
import { RECENT_TURN_PAIRS } from "@/features/chat/conversationHistory";
import { finalizeChatTurnPayload } from "@/application/chat/chatTurnPayload";
import {
  captureSessionTitleRole,
  resolveCurrentPreflightRoute,
} from "@/application/chat/chatTurnRouting";
import {
  liveModel,
  openRouterReasoning,
  type runLiveSingleShot,
} from "@/features/chat/agent/aiLiveHarness";
import {
  buildThinkingParams,
  getEffortForTask,
  type EffortLevel,
  type ThinkingParams,
} from "@/features/chat/agent/modelLimits";
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { generateSessionTitle } from "@/features/chat/chatContentGeneration";
import type { ChatMessage } from "@/features/chat/chatTypes";
import {
  createSummarizationPrompt,
  runSummarization,
} from "@/features/chat/summarization";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS, type AiSettings } from "@/features/chat/types";
import { getPromptCatalog } from "@/prompts/index";
import type { RequestCase } from "./requestCase.testSupport";

type LiveArgs = Parameters<typeof runLiveSingleShot>;
const file = "singleShot.live.test.ts";
const titleInput = [
  "剣道大会のシーンを書きたい",
  "では、朱音と蓮の会話から始めましょう。",
] as const;

function liveSettings(): AiSettings {
  return { ...DEFAULT_AI_SETTINGS, provider: "openrouter", model: liveModel() };
}

function sendOptions(model: string, thinking: ThinkingParams) {
  return {
    model,
    reasoning: openRouterReasoning(
      thinking.reasoningEnabled,
      thinking.reasoningEffort,
    ),
  };
}

export async function sessionTitleArgs(): Promise<LiveArgs> {
  const settings = liveSettings();
  const thinking = buildThinkingParams(
    settings.model,
    getEffortForTask("session_title"),
    "omitted",
    settings.thinkingEnabled,
    settings,
    settings.modelApiVariant,
  );
  // 題の送り口は要約と異なり上限を指定しない。
  return [
    getPromptCatalog("ja").chatApi.buildSessionTitlePrompt(...titleInput),
    { send: sendOptions(settings.model, thinking) },
  ];
}

function mkMsg(role: "user" | "assistant", content: string): ChatMessage {
  return {
    id: `m-${role}`,
    sessionId: "s-test",
    role,
    content,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const candidates = [
  mkMsg("user", "主人公・朱音の設定を相談したい。"),
  mkMsg(
    "assistant",
    "朱音は16歳、古書店でアルバイト。蓮とは幼馴染、という設定でどうでしょう。",
  ),
];
const summaryOptions = {
  lang: "ja",
  generation: 1,
  sourceMsgCount: candidates.length,
  lastMsgId: candidates.at(-1)!.id,
};

function summaryRoute(
  activeSettings: AiSettings,
  taskEffort: EffortLevel,
  messages: { role: string; content: string }[],
) {
  const route = resolveChatTurnRoute({
    surface: "chat",
    activeSettings,
    activeApiVariant: activeSettings.modelApiVariant,
    taskEffort,
  });
  finalizeChatTurnPayload({ route, fallbackSystemPrompt: "", messages });
  return route;
}

export async function summarizationArgs(input = candidates): Promise<LiveArgs> {
  const prompt = await createSummarizationPrompt(input, summaryOptions);
  const route = summaryRoute(liveSettings(), "low", [
    { role: "user", content: prompt },
  ]);
  return [
    prompt,
    {
      send: {
        ...sendOptions(route.model, route.thinking),
        maxTokens: route.outputBudget.requestMaxOutputTokens ?? undefined,
      },
    },
  ];
}

// 自動選別は直近の会話を残し、古い assistant だけを要約する。
export const automaticSummaryArgs = () =>
  summarizationArgs(candidates.filter((m) => m.role === "assistant"));

export async function automaticSummary(isAuthorized: () => boolean) {
  const history = [
    ...candidates,
    ...Array.from({ length: RECENT_TURN_PAIRS }, (_, i) =>
      candidates.map((m) => ({ ...m, id: `${m.id}-${i}` })),
    ).flat(),
  ];
  return maybeRunSummarization(
    "s-test",
    getCurrentProjectId(),
    "summary",
    history,
    1,
    "ja",
    () => {},
    isAuthorized,
  );
}

export const savedMessages = candidates.map(({ id }) => ({ id }));

export const chatRequests: RequestCase[] = [
  {
    file,
    surface: "session_title",
    product: () =>
      generateSessionTitle(
        ...titleInput,
        captureSessionTitleRole()(resolveCurrentPreflightRoute("chat")),
        "ja",
        getCurrentProjectId(),
      ),
    live: sessionTitleArgs,
  },
  {
    file,
    surface: "summarization",
    // 自動選別は assistant のみ。live の user と assistant を選別済みの入力として渡す。
    product: () =>
      runSummarization(
        candidates,
        (messages, thinking) => {
          const settings =
            resolveCurrentPreflightRoute("chat")?.effectiveSettings;
          if (!settings || !thinking?.effort)
            throw new Error("要約の設定が必要です");
          const route = summaryRoute(settings, thinking.effort, messages);
          return sendChatMessageWithThinking(
            messages,
            { projectId: getCurrentProjectId(), pathId: "summarization" },
            route.thinking,
            undefined,
            route.apiVariant,
            undefined,
            route.model,
            route.providerOverride,
            route.endpointId,
            route.outputBudget.requestMaxOutputTokens,
            route.provider,
            route.resolvedEndpointId,
            route.resolvedOllamaEndpoint,
          );
        },
        { ...summaryOptions, projectId: getCurrentProjectId() },
      ),
    live: summarizationArgs,
  },
];
