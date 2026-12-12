/// <reference lib="es2024.string" />

import type {
  AgentRunCheckpointCounters,
  AgentRunCheckpointCut,
} from "../shared/agentRunCheckpointWire.js";
import {
  parseAgentRunStartW0,
  type AgentRunStartW0,
} from "../shared/agentRunLifecycleWire.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadWord,
} from "../shared/agentRunResumeWire.js";
import { isAlreadyExecuted } from "./agentRunAdoptedCreateDigest.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

type AgentRunCheckpointResult = Omit<
  Extract<AgentRunCheckpointCut, { kind: "tool_result" }>,
  "kind" | "content"
> &
  (
    | { content: string; contentOmitted?: never }
    | { contentOmitted: true; content?: never }
  );

type AgentRunCheckpointQuestion = Omit<
  Extract<AgentRunCheckpointCut, { kind: "question" }>,
  "kind"
>;

type AgentRunCheckpointInjection = Omit<
  Extract<AgentRunCheckpointCut, { kind: "injection" }>,
  "kind" | "generation"
> & { awaiting?: number };

export interface AgentRunCheckpointBatch {
  tools: Map<string, { name: string; cutDigest?: string } | undefined>;
  totalCalls: number;
  userQuestionCalls: number;
}

interface AgentRunCheckpointResponse {
  executionId: string;
  text: string;
  thinkingBlocks: Readonly<Record<string, unknown>>[];
  toolUseIds: string[];
  results: AgentRunCheckpointResult[];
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
  counters: AgentRunCheckpointCounters;
  conversation: AgentRunCheckpointResponse[];
  injection?: AgentRunCheckpointInjection;
  phase: "awaiting_response" | "batch" | "terminal" | "question";
  question: AgentRunCheckpointQuestion | null;
}

export function hasAgentRunCheckpointV1State(
  checkpoint: Record<string, unknown>,
  origin: AgentRunCheckpointV1["origin"],
): checkpoint is Record<string, unknown> & { conversation: unknown[] } {
  return (
    isAgentRunReadRecord(checkpoint.counters) &&
    Array.isArray(checkpoint.conversation) &&
    // AgentRunCheckpointV1["phase"] の全値と、待機状態の approval を受け付ける。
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

export function prepareAgentRunCheckpoint(checkpoint: AgentRunCheckpointV1) {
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
    question: null,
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

function countersCoverBatch(
  next: AgentRunCheckpointCounters,
  previous: AgentRunCheckpointCounters,
  batch: AgentRunCheckpointBatch,
): boolean {
  return (
    next.totalCalls >= Math.max(previous.totalCalls, batch.totalCalls) &&
    next.userQuestionCalls >=
      Math.max(previous.userQuestionCalls, batch.userQuestionCalls) &&
    next.totalTokens >= previous.totalTokens &&
    (next.limitMessageInserted || !previous.limitMessageInserted) &&
    (next.limitReason !== null || previous.limitReason === null) &&
    next.research.callCount >= previous.research.callCount &&
    next.uiOperations.attempts >= previous.uiOperations.attempts &&
    next.ir.calls >= previous.ir.calls &&
    next.ir.chars >= previous.ir.chars &&
    (next.tokensIn ?? -1) >= (previous.tokensIn ?? -1) &&
    (next.tokensOut ?? -1) >= (previous.tokensOut ?? -1) &&
    (next.cost ?? -1) >= (previous.cost ?? -1)
  );
}

export function buildAgentRunCutCheckpoint(
  checkpoint: AgentRunCheckpointV1,
  batch: AgentRunCheckpointBatch | undefined,
  cut: AgentRunCheckpointCut,
) {
  if (cut.kind === "injection") {
    const previous = checkpoint.injection;
    if (
      previous?.awaiting !== undefined &&
      cut.generation !== previous.awaiting
    )
      return "injection_generation_mismatch" as const;
    const items = new Map(
      previous?.items.map((item) => [canonicalJson(item), item]),
    );
    for (const item of cut.items) items.set(canonicalJson(item), item);
    const unrecorded = cut.unrecorded || (previous?.unrecorded ?? false);
    if (
      previous &&
      previous.awaiting === undefined &&
      items.size === previous.items.length &&
      unrecorded === previous.unrecorded
    )
      return null;
    return prepareAgentRunCheckpoint({
      ...checkpoint,
      injection: { items: [...items.values()], unrecorded },
    });
  }

  const latest = checkpoint.conversation.at(-1);
  if (!latest || !batch) return;
  const resultIds = new Set(latest.results.map(({ toolUseId }) => toolUseId));
  if (cut.kind === "counters") {
    if (
      !latest.toolUseIds.every((id) => resultIds.has(id)) ||
      !countersCoverBatch(cut.counters, checkpoint.counters, batch)
    )
      return;
    return prepareAgentRunCheckpoint({
      ...checkpoint,
      counters: cut.counters,
      phase: latest.toolUseIds.length ? "awaiting_response" : checkpoint.phase,
    });
  }

  const tool = batch.tools.get(cut.toolUseId);
  if (!tool || !latest.toolUseIds.includes(cut.toolUseId)) return;
  // 本文を省く結果も再送を照合できるよう、digest は main のメモリだけに持つ。
  const cutDigest = sha256Hex(
    canonicalJson(
      cut.kind === "question"
        ? cut.spec.questions.map(({ header, ...item }) => ({
            ...item,
            header: header ?? null,
          }))
        : cut,
    ),
  );
  if (cut.kind === "question") {
    if (tool.name !== "ask_user") return;
    if (resultIds.has(cut.toolUseId)) return null;
    if (checkpoint.question)
      return checkpoint.question.toolUseId === cut.toolUseId &&
        tool.cutDigest === cutDigest
        ? null
        : undefined;
    const question = {
      toolUseId: cut.toolUseId,
      spec: {
        questions: cut.spec.questions.map(
          ({ question, header, options, kind, allowFreeText }) => ({
            question: question.toWellFormed(),
            ...(header === undefined ? {} : { header: header.toWellFormed() }),
            kind,
            options: options.map((option) => option.toWellFormed()),
            allowFreeText,
          }),
        ),
      },
    };
    const next = prepareAgentRunCheckpoint({
      ...checkpoint,
      phase: "question",
      question,
    });
    if (next) tool.cutDigest = cutDigest;
    return next;
  }

  if (resultIds.has(cut.toolUseId))
    return tool.cutDigest === cutDigest ? null : undefined;
  if (tool.name === "create_codex_entry" && isAlreadyExecuted(cut.content))
    return;
  // 作成の結果は露出も版の根拠も持たない。容量超過の時に欄だけ削って正規の受領に
  // 見せかけないよう、最初から保存しない（余裕のある回と上限付近の回で扱いを変えない）。
  if (
    tool.name === "create_codex_entry" &&
    (cut.basis !== undefined || (cut.exposure?.length ?? 0) > 0)
  )
    return;
  const result: AgentRunCheckpointResult = {
    toolUseId: cut.toolUseId,
    isError: cut.isError,
    summary: cut.summary.toWellFormed(),
    tokensUsed: cut.tokensUsed,
    ...(cut.basis ? { basis: cut.basis } : {}),
    ...(!cut.isError && cut.exposure !== undefined
      ? { exposure: cut.exposure }
      : {}),
    ...(tool.name === "search_events"
      ? { contentOmitted: true }
      : { content: cut.content.toWellFormed() }),
  };
  const candidate: AgentRunCheckpointV1 = {
    ...checkpoint,
    ...(checkpoint.question?.toolUseId === cut.toolUseId
      ? { question: null, phase: "batch" }
      : {}),
    conversation: [
      ...checkpoint.conversation.slice(0, -1),
      { ...latest, results: [...latest.results, result] },
    ],
  };
  let next = prepareAgentRunCheckpoint(candidate);
  if (!next && result.basis) {
    delete result.basis;
    next = prepareAgentRunCheckpoint(candidate);
  }
  if (!next && result.exposure) {
    delete result.exposure;
    next = prepareAgentRunCheckpoint(candidate);
  }
  if (next) tool.cutDigest = cutDigest;
  return next;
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
      checkpoint.phase !== "terminal" &&
      checkpoint.phase !== "question") ||
    !Array.isArray(checkpoint.conversation)
  )
    return false;

  const recordedIds = new Set<string>();
  for (const [index, response] of checkpoint.conversation.entries()) {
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
    if (index < checkpoint.conversation.length - 1) {
      const resultIds = new Set(
        response.results.map(
          (result: Record<string, unknown>) => result.toolUseId,
        ),
      );
      if (!response.toolUseIds.every((id: string) => resultIds.has(id)))
        return false;
    }
    recordedIds.add(response.executionId);
  }
  return ledgerExecutionIds.every((id) => recordedIds.has(id));
}
