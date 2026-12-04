import {
  parseAgentRunStartW0,
  type AgentRunStartW0,
} from "../shared/agentRunLifecycleWire.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadWord,
} from "../shared/agentRunResumeWire.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

interface AgentRunCheckpointResponse {
  executionId: string;
  text: string;
  thinkingBlocks: Readonly<Record<string, unknown>>[];
  toolUseIds: string[];
  results: [];
}

export interface AgentRunCheckpointV1 {
  v: 1;
  route: "legacy";
  origin: {
    user: {
      id: string;
      content: string;
      createdAt: string;
      mentionedSceneIds: string[];
    };
    assistant: { id: string; createdAt: string };
  };
  turn: AgentRunStartW0["turn"];
  limits: AgentRunStartW0["limits"];
  counters: {
    totalCalls: number;
    userQuestionCalls: number;
    totalTokens: number;
    limitMessageInserted: boolean;
    limitReason: null;
    research: { callCount: number };
    uiOperations: { attempts: number };
    ir: { calls: number; chars: number };
    tokensIn: null;
    tokensOut: null;
    cost: null;
  };
  conversation: AgentRunCheckpointResponse[];
  phase: "awaiting_response" | "batch" | "terminal";
  question: null;
}

export function hasAgentRunCheckpointV1State(
  checkpoint: Record<string, unknown>,
  origin: AgentRunCheckpointV1["origin"],
): checkpoint is Record<string, unknown> & { conversation: unknown[] } {
  return (
    isAgentRunReadRecord(checkpoint.counters) &&
    Array.isArray(checkpoint.conversation) &&
    // AgentRunCheckpointV1["phase"] の全値と、待機状態の question／approval を受け付ける。
    isAgentRunReadWord(
      ["awaiting_response", "batch", "terminal", "question", "approval"],
      checkpoint.phase,
    ) &&
    Object.hasOwn(checkpoint, "question") &&
    parseAgentRunStartW0({
      userCreatedAt: origin.user.createdAt,
      assistantCreatedAt: origin.assistant.createdAt,
      turn: checkpoint.turn,
      limits: checkpoint.limits,
    }) !== undefined
  );
}

export function buildInitialAgentRunCheckpoint({
  userMessageId,
  userMessage,
  assistantMessageId,
  w0,
}: {
  userMessageId: string;
  userMessage: string;
  assistantMessageId: string;
  w0: AgentRunStartW0;
}): { checkpoint: AgentRunCheckpointV1; digest: string } | undefined {
  const {
    activeSceneId,
    effectiveSceneId,
    mentionedSceneIds,
    mentionedCodexIds,
    commandInstruction,
  } = w0.turn;
  const { tokenBudget, maxToolCalls, maxUserQuestions } = w0.limits;
  const checkpoint: AgentRunCheckpointV1 = {
    v: 1,
    route: "legacy",
    origin: {
      user: {
        id: userMessageId,
        content: userMessage,
        createdAt: w0.userCreatedAt,
        mentionedSceneIds: [...mentionedSceneIds],
      },
      assistant: { id: assistantMessageId, createdAt: w0.assistantCreatedAt },
    },
    turn: {
      activeSceneId,
      effectiveSceneId,
      mentionedSceneIds: [...mentionedSceneIds],
      mentionedCodexIds: [...mentionedCodexIds],
      commandInstruction,
    },
    limits: { tokenBudget, maxToolCalls, maxUserQuestions },
    counters: {
      totalCalls: 0,
      userQuestionCalls: 0,
      totalTokens: 0,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { calls: 0, chars: 0 },
      tokensIn: null,
      tokensOut: null,
      cost: null,
    },
    conversation: [],
    phase: "awaiting_response",
    question: null,
  };
  return prepareAgentRunCheckpoint(checkpoint);
}

function prepareAgentRunCheckpoint(checkpoint: AgentRunCheckpointV1) {
  if (
    Buffer.byteLength(JSON.stringify(checkpoint), "utf8") >
    deriveCheckpointByteCap(checkpoint.limits.tokenBudget)
  ) {
    return undefined;
  }
  return { checkpoint, digest: sha256Hex(canonicalJson(checkpoint)) };
}

export function buildAgentRunResponseCheckpoint(
  checkpoint: AgentRunCheckpointV1,
  {
    executionId,
    responseBlocks = [],
    toolUses,
  }: {
    executionId: string;
    responseBlocks?: readonly Readonly<Record<string, unknown>>[];
    toolUses: readonly { id: string }[];
  },
) {
  const text: string[] = [];
  const thinkingBlocks: AgentRunCheckpointResponse["thinkingBlocks"] = [];
  for (const block of responseBlocks) {
    if (block.type === "text" && typeof block.content === "string") {
      text.push(block.content);
    } else if (block.type === "thinking") {
      thinkingBlocks.push(block);
    }
  }
  const toolUseIds = toolUses.map(({ id }) => id);
  return prepareAgentRunCheckpoint({
    ...checkpoint,
    phase: toolUseIds.length ? "batch" : "terminal",
    conversation: [
      ...checkpoint.conversation,
      {
        executionId,
        text: text.join("\n"),
        thinkingBlocks,
        toolUseIds,
        results: [],
      },
    ],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOriginId(value: unknown): boolean {
  return (
    isRecord(value) && typeof value.id === "string" && value.id.trim() !== ""
  );
}

export function ledgerCoveredByCheckpoint(
  ledgerExecutionIds: readonly string[],
  checkpoint: unknown,
): boolean {
  if (
    !isRecord(checkpoint) ||
    checkpoint.v !== 1 ||
    checkpoint.route !== "legacy" ||
    !isRecord(checkpoint.origin) ||
    !hasOriginId(checkpoint.origin.user) ||
    !hasOriginId(checkpoint.origin.assistant) ||
    (checkpoint.phase !== "awaiting_response" &&
      checkpoint.phase !== "batch" &&
      checkpoint.phase !== "terminal") ||
    !Array.isArray(checkpoint.conversation)
  )
    return false;

  const recordedIds = new Set<string>();
  for (const response of checkpoint.conversation) {
    if (
      !isRecord(response) ||
      typeof response.executionId !== "string" ||
      response.executionId.trim() === "" ||
      typeof response.text !== "string" ||
      !Array.isArray(response.thinkingBlocks) ||
      !response.thinkingBlocks.every(
        (block: unknown) => isRecord(block) && block.type === "thinking",
      ) ||
      !Array.isArray(response.toolUseIds) ||
      !response.toolUseIds.every((id: unknown) => typeof id === "string") ||
      !Array.isArray(response.results) ||
      !response.results.every((result: unknown) => isRecord(result))
    )
      return false;
    recordedIds.add(response.executionId);
  }
  return ledgerExecutionIds.every((id) => recordedIds.has(id));
}
