import type { ModelMessage } from "ai";
import { M4_READ_TOOL_NAMES } from "../../shared/agentReadToolDefinitions.js";
import { AGENT_RUN_TOOL_EXPOSURE } from "../../shared/agentRunToolExposure.js";
import { RESEARCH_SUBAGENT_TOOL } from "../../shared/researchToolDefinitions.js";
import { SESSION_PLAN_READ_TOOL_NAME } from "../../shared/sessionPlanTools.js";
import type { AgentWireToolUse } from "./agentWire.js";
import type {
  MemoryStepCall,
  MemoryStepFill,
  MemoryStepIdentity,
} from "./napiMemoryBackend.js";

export type SavedMastraStep = MemoryStepIdentity & {
  readonly stepNumber: number;
  readonly sdkMessageId: string;
  readonly calls: readonly (Omit<MemoryStepCall, "args"> &
    Pick<MemoryStepFill, "exposure"> & { readonly args: unknown })[];
};

type SourceDisposition = "current" | "changed" | "hidden";

const CHANGED_SOURCE_RESULT =
  "This result was removed because its source changed while the run was paused. Read the source again if needed.";
// 手順の読み（DR-RB-4 と D16）は、保存された結果が source の基準を持たないので、再入の時に変更済みとして置き換える。
export const durableReadTools: ReadonlySet<string> = new Set<string>([
  ...M4_READ_TOOL_NAMES,
  SESSION_PLAN_READ_TOOL_NAME,
]);

// 調べ役（run_research）は子の読みの版を和集合で返す。版が分からない時は書込みを止めるので、ここにだけ足す。
// durableReadTools と M4_READ_TOOL_NAMES には足さない（子が自分を呼べない・履歴の置換の対象を変えない）。
const codexReads = new Set<string>([
  ...M4_READ_TOOL_NAMES.filter(
    (name) => AGENT_RUN_TOOL_EXPOSURE[name] === "codex",
  ),
  RESEARCH_SUBAGENT_TOOL,
]);

// 空配列は「露出した項目なし」。欄が欠けた成功の読みと、調べ役の失敗は版が分からない。
// 調べ役の失敗は子が読んだ内容を返せないので、失敗の値（error-text）でも欄が無ければ版が分からない（DR-A3R-32 決定 3）。
// ほかの読みの失敗の値は内容を出していないので、数えない。
export function missingCodexExposure(
  name: string,
  result: unknown,
  exposure: MemoryStepFill["exposure"],
) {
  return (
    codexReads.has(name) &&
    !Array.isArray(exposure) &&
    (typeof result === "string" || name === RESEARCH_SUBAGENT_TOOL)
  );
}

function invalidHistory(): Error {
  return new Error("MASTRA_MEMORY_REENTRY_HISTORY_INVALID");
}

function savedOutput(value: unknown) {
  if (typeof value === "string") return { type: "text" as const, value };
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    "type" in value &&
    value.type === "error-text" &&
    "value" in value &&
    typeof value.value === "string"
  ) {
    return { type: "error-text" as const, value: value.value };
  }
  throw invalidHistory();
}

/** Assemble completed batches in their persisted order, after source revalidation. */
export async function restoreDurableMastraHistory(input: {
  readonly scope: MemoryStepIdentity;
  readonly lastCompletedStep: number;
  readonly steps: readonly SavedMastraStep[];
  readonly toolNames: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly evaluate: (
    call: SavedMastraStep["calls"][number],
  ) => Promise<SourceDisposition>;
}): Promise<{ messages: ModelMessage[]; priorToolUses: AgentWireToolUse[] }> {
  const { scope, steps, lastCompletedStep, toolNames, signal, evaluate } =
    input;
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(lastCompletedStep) ||
    lastCompletedStep < 0 ||
    steps.length !== lastCompletedStep
  )
    throw invalidHistory();

  const messages: ModelMessage[] = [];
  const priorToolUses: AgentWireToolUse[] = [];

  for (const [index, step] of steps.entries()) {
    if (
      step.runId !== scope.runId ||
      step.projectId !== scope.projectId ||
      step.chatSessionId !== scope.chatSessionId ||
      step.turnId !== scope.turnId ||
      step.stepNumber !== index + 1 ||
      !step.sdkMessageId.trim() ||
      !step.calls.length
    )
      throw invalidHistory();

    const assistantContent: Exclude<
      Extract<ModelMessage, { role: "assistant" }>["content"],
      string
    > = [];
    const resultContent: Extract<ModelMessage, { role: "tool" }>["content"] =
      [];
    const callsInBatch = new Set<string>();

    for (const saved of step.calls) {
      signal.throwIfAborted();
      const { toolCallId, toolName, args, result } = saved;
      if (
        !toolCallId.trim() ||
        toolCallId !== toolCallId.trim() ||
        !toolNames.has(toolName) ||
        callsInBatch.has(toolCallId) ||
        !args ||
        typeof args !== "object" ||
        Array.isArray(args)
      )
        throw invalidHistory();
      if (missingCodexExposure(toolName, result, saved.exposure))
        throw new Error("MASTRA_MEMORY_REENTRY_UNVERIFIABLE");
      callsInBatch.add(toolCallId);

      const toolInput = structuredClone(args) as Record<string, unknown>;
      const disposition = await evaluate(saved);
      signal.throwIfAborted();
      if (disposition === "hidden")
        throw new Error("MASTRA_MEMORY_REENTRY_HIDDEN_SOURCE");
      if (disposition !== "current" && disposition !== "changed")
        throw invalidHistory();
      const output = savedOutput(result);
      if (
        disposition === "changed" ||
        (durableReadTools.has(toolName) && !saved.sourceBasis?.length)
      )
        output.value = CHANGED_SOURCE_RESULT;

      priorToolUses.push({ id: toolCallId, name: toolName, input: toolInput });
      assistantContent.push({
        type: "tool-call",
        toolCallId,
        toolName,
        input: toolInput,
      });
      resultContent.push({ type: "tool-result", toolCallId, toolName, output });
    }
    messages.push(
      { role: "assistant", content: assistantContent },
      { role: "tool", content: resultContent },
    );
  }
  return { messages, priorToolUses };
}
