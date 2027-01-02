import { randomUUID } from "node:crypto";
import { createAgentToolLoop } from "../shared/agentEventReads.js";
import {
  createM4ReadToolDefinitions,
  M4_READ_TOOL_NAMES,
} from "../shared/agentReadToolDefinitions.js";
import type { MastraAgentToolBinding } from "../shared/agentToolBinding.js";
import { AgentToolGuidanceError } from "../shared/agentToolFailure.js";
import type {
  MastraAgentTurnStartRequest,
  MastraResearchProgress,
} from "../shared/mastraAgentTurnWire.js";
import { createMastraUiToolDefinitions } from "../shared/mastraUiToolDefinitions.js";
import { createResearchExposureUnion } from "../shared/researchExposure.js";
import { TURN_PAYLOAD_SAFETY_MARGIN_TOKENS } from "../shared/turnPayloadFinalizer.js";
import {
  RESEARCH_SUBAGENT_TOOL,
  RESEARCH_TOOL_DEFINITION,
  RESEARCH_UI_TOOL_NAMES,
} from "../shared/researchToolDefinitions.js";
import {
  deriveResearchSubagentMaxToolCalls,
  deriveResearchSubagentTokenBudget,
  TOOL_RESULT_TOKEN_CAP_RATIO,
} from "./mastra/agentLoopRules.js";
import {
  RESEARCH_SUBAGENT_TOOL_NAMES,
  runResearchSubagent,
} from "./mastra/researchSubagentLoop.js";
import type { MastraTurnOwner, ResearchTurn } from "./mastraTurnOwner.js";
import type { createTurnReadBindings } from "./mastraTurnReadBindings.js";

type ResearchOptions = Pick<
  Parameters<typeof runResearchSubagent>[0],
  | "runtime"
  | "route"
  | "send"
  | "assertSendAllowed"
  | "sink"
  | "abortInFlight"
  | "isTurnStopped"
> & {
  turn: ResearchTurn;
  request: MastraAgentTurnStartRequest;
  assertActionLive: () => void;
  requestUiTool: MastraTurnOwner["requestUiTool"];
  progress: (event: MastraResearchProgress) => void;
  createReads: typeof createTurnReadBindings;
  readContext: Omit<
    Parameters<typeof createTurnReadBindings>[0],
    "request" | "toolDefinitions" | "resultTokenCap" | "eventReads"
  >;
};

export function createResearchTool(
  options: ResearchOptions,
): MastraAgentToolBinding {
  const {
    turn,
    request,
    assertActionLive,
    progress,
    requestUiTool,
    readContext,
    createReads,
    ...loop
  } = options;
  const {
    tokenBudget,
    maxToolCalls,
    maxUserQuestions,
    contextWindow,
    requestMaxOutputTokens,
    research,
  } = request.loop;
  if (!research) throw new Error("MASTRA_AGENT_TURN_INVALID");
  const countTokens = (text: string) => readContext.tokenizer.countTokens(text);
  const callBox = { value: 0 };
  const definitions = [
    ...createM4ReadToolDefinitions(),
    ...createMastraUiToolDefinitions(),
  ];
  const toolDefinitions = RESEARCH_SUBAGENT_TOOL_NAMES.map(
    (name) => definitions.find((tool) => tool.name === name)!,
  );
  const uiBindings = RESEARCH_UI_TOOL_NAMES.map(
    (name): MastraAgentToolBinding => ({
      name,
      readOnly: true,
      description: toolDefinitions.find((tool) => tool.name === name)!
        .description,
      async execute(args) {
        const result = await requestUiTool(
          turn.turnId,
          randomUUID(),
          name,
          args as Record<string, unknown>,
        );
        if (result.error) throw new AgentToolGuidanceError(result.error);
        return {
          text:
            result.content == null
              ? result.summary || "No result (not found)."
              : JSON.stringify(result.content),
          summary: result.summary,
          tokensUsed: result.tokensUsed,
        };
      },
    }),
  );
  let reads: Awaited<ReturnType<typeof createTurnReadBindings>> | undefined;
  return {
    name: RESEARCH_SUBAGENT_TOOL,
    description: RESEARCH_TOOL_DEFINITION.description,
    readOnly: true,
    async execute(args, context) {
      const task = (args as { task?: unknown })?.task;
      if (typeof task !== "string" || !task.trim())
        throw new AgentToolGuidanceError(
          "run_research requires a non-empty 'task'.",
        );
      assertActionLive();
      const stop = new AbortController();
      turn.stopStream = () => stop.abort();
      try {
        const child = (reads ??= await createReads({
          ...readContext,
          // 調べ役の読みの控えは親の回と分ける（親の書込みの根拠に混ぜない）。
          eventReads: createAgentToolLoop(),
          request: {
            ...request,
            tools: M4_READ_TOOL_NAMES,
            fullyInjectedIds: [],
          },
          toolDefinitions,
          resultTokenCap: Math.max(
            1,
            Math.floor(
              deriveResearchSubagentTokenBudget(tokenBudget) *
                TOOL_RESULT_TOKEN_CAP_RATIO,
            ),
          ),
        }));
        const union = context.includeSourceBasis
          ? createResearchExposureUnion(
              turn.currentSceneId,
              turn.currentSceneId,
            )
          : undefined;
        // 宣言外・引数不正など、binding に届かなかった読みも漏らさない。
        let pendingExposure = 0;
        const bindings = [...child.bindings, ...uiBindings].map(
          (binding): MastraAgentToolBinding => ({
            ...binding,
            async execute(input, ctx) {
              assertActionLive();
              if (!union?.needsExposure(binding.name))
                return binding.execute(input, ctx);
              const result = await binding.execute(input, {
                ...ctx,
                includeSourceBasis: true,
              });
              union.add(binding.name, result);
              pendingExposure--;
              return result;
            },
          }),
        );
        const result = await runResearchSubagent({
          ...loop,
          ...research,
          tokenBudget,
          maxToolCalls,
          maxUserQuestions,
          inputWindowTokens:
            contextWindow -
            requestMaxOutputTokens -
            TURN_PAYLOAD_SAFETY_MARGIN_TOKENS,
          countTokens,
          toolDefinitions,
          bindings,
          callBox,
          researchInstruction: task.trim(),
          parentExecutionId: turn.handle!.executionId,
          userStop: stop.signal,
          signal: turn.controller.signal,
          registerExecution(begin, sink) {
            turn.backgroundExecutions.set(begin, sink);
            return () => turn.backgroundExecutions.delete(begin);
          },
          onToolResponse(names) {
            child.clear();
            if (!union) return;
            for (const name of names) {
              if (!RESEARCH_SUBAGENT_TOOL_NAMES.some((tool) => tool === name))
                union.add(name, {});
              else if (union.needsExposure(name)) pendingExposure++;
            }
          },
          onProgress({ phase, totalCalls, maxCalls, toolName }) {
            if (phase === "started")
              progress({ kind: "research", phase, totalCalls, maxCalls });
            if (phase === "tool") {
              const name = RESEARCH_SUBAGENT_TOOL_NAMES.find(
                (tool) => tool === toolName,
              );
              if (name)
                progress({
                  kind: "research",
                  phase,
                  totalCalls,
                  maxCalls,
                  toolName: name,
                });
            }
          },
        });
        progress({
          kind: "research",
          phase: "finished",
          totalCalls: result.toolCalls,
          maxCalls: deriveResearchSubagentMaxToolCalls(maxToolCalls),
          usage: result.usage,
        });
        if (result.status === "stopped") assertActionLive();
        if (result.status !== "completed")
          throw new Error("MASTRA_AGENT_TURN_FAILED");
        const text = JSON.stringify({
          findings: result.findings,
          toolCalls: result.toolCalls,
        });
        return {
          text,
          summary: result.summary,
          tokensUsed: countTokens(text),
          ...(pendingExposure === 0 && union?.finish()),
        };
      } finally {
        turn.stopStream = undefined;
      }
    },
  };
}
