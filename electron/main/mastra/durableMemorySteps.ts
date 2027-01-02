import type { IterationCompleteContext } from "@mastra/core/agent";
import {
  MASTRA_APPROVAL_TOOLS,
  mastraApprovalArgsTooLarge,
  type MastraRefusedApprovalArgs,
} from "../agentApprovalProtectedTools.js";
import { mastraToolArgsDigest } from "../agentArgsDigest.js";
import { sameJsonValue } from "./agentLanguageModel.js";
import type { AgentWireBlock } from "./agentWire.js";
import {
  durableReadTools,
  missingCodexExposure,
} from "./durableMemoryHistory.js";
import { RESEARCH_SUBAGENT_TOOL } from "../../shared/researchToolDefinitions.js";
import type {
  MemoryStepCounts,
  MemoryStepFill,
  MemoryStepIdentity,
  ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

type ToolResult = string | { type: "error-text"; value: string };

// 履歴の置換対象とは別に、版が分からない読みの後も保存物を書き換えない道具だけを許す。
// 調べ役は読みだけの道具を呼ぶ（書込み・質問は子の道具の集まりに無い）ので、ここに足す。
const allowedAfterMissingExposure = new Set([
  ...durableReadTools,
  RESEARCH_SUBAGENT_TOOL,
  "get_ui_state",
  "get_app_help_index",
  "get_app_help",
  "ask_user",
  "show_figure",
  "show_page",
]);

/** One instance per SDK generate. Only the completed iteration may release the next send. */
export function createDurableMemorySteps(
  backend: ScopedMemoryBackend,
  identity: MemoryStepIdentity,
  assistantMessageId: string,
  signal: AbortSignal,
  providerIdsBySdkId: ReadonlyMap<string, string>,
  getCounts?: (nextSend: number | null) => MemoryStepCounts,
  onMissingExposure?: () => void,
  refusedApprovalArgs?: ReadonlyMap<string, MastraRefusedApprovalArgs>,
) {
  const providerId = (id: string) => providerIdsBySdkId.get(id) ?? id;
  const expected = new Map<
    string,
    {
      name: string;
      input: Record<string, unknown>;
      index: number;
      result?: ToolResult;
    }
  >();
  let failure: Error | undefined;
  let missingExposure = false;
  let stepNumber = 0;
  let filled = 0;
  const stepKey = () => ({
    runId: identity.runId,
    projectId: identity.projectId,
    chatSessionId: identity.chatSessionId,
    turnId: identity.turnId,
    stepNumber,
  });
  const fail = (error: unknown) => {
    failure ??=
      error instanceof Error ? error : new Error("MASTRA_MEMORY_STEP_FAILED");
    return failure;
  };
  const checkReceipt = (json: string) => {
    const receipt = JSON.parse(json);
    if (
      receipt?.runId !== identity.runId ||
      receipt.stepNumber !== stepNumber ||
      receipt.sdkMessageId !== assistantMessageId
    )
      throw new Error("MASTRA_MEMORY_STEP_RECEIPT_MISMATCH");
  };
  const assertHealthy = () => {
    signal.throwIfAborted();
    if (failure) throw failure;
  };
  const assertReady = () => {
    assertHealthy();
    if (expected.size) throw new Error("MASTRA_MEMORY_STEP_INCOMPLETE");
  };
  const callFor = (id: string, name: string) => {
    const call = expected.get(id);
    if (!call || call.name !== name || call.result !== undefined)
      throw fail(new Error("MASTRA_MEMORY_STEP_MISMATCH"));
    return call;
  };

  return {
    assertReady,
    canExecute(id: string, name: string) {
      // 保存失敗は回を止める。版の欠けで断った結果は段に残す。
      assertHealthy();
      // 逐次実行なので、計数などで fill まで届かなかった読みもここで分かる。
      if (callFor(id, name).index !== filled)
        throw fail(new Error("MASTRA_MEMORY_STEP_INCOMPLETE"));
      return !missingExposure || allowedAfterMissingExposure.has(name);
    },
    stopped() {
      fail(new Error("MASTRA_MEMORY_STEP_NOT_FILLED_ON_STOP"));
    },
    async open(blocks: readonly AgentWireBlock[]) {
      try {
        assertReady();
        const calls = blocks.flatMap((block) => {
          if (block.type !== "tool_use") return [];
          const { id, name, input } = block;
          if (!id || expected.has(id))
            throw new Error("MASTRA_MEMORY_STEP_MISMATCH");
          expected.set(id, { name, input, index: expected.size });
          const args =
            MASTRA_APPROVAL_TOOLS.has(name) &&
            !mastraApprovalArgsTooLarge(name, input)
              ? input
              : { digest: mastraToolArgsDigest(input) };
          return [{ toolCallId: id, toolName: name, args }];
        });
        if (!calls.length) return;
        stepNumber++;
        filled = 0;
        checkReceipt(
          await backend.memoryStepOpen({
            ...stepKey(),
            sdkMessageId: assistantMessageId,
            calls,
            ...(getCounts && { counts: getCounts(null) }),
            response: {
              blocks: blocks.map((block) =>
                block.type === "tool_use"
                  ? { type: block.type, id: block.id }
                  : block,
              ),
            },
          }),
        );
        signal.throwIfAborted();
      } catch (error) {
        throw fail(error);
      }
    },
    async fill(
      toolCallId: string,
      name: string,
      result: ToolResult,
      {
        sourceBasis,
        exposure,
      }: Pick<MemoryStepFill, "sourceBasis" | "exposure"> = {},
    ) {
      try {
        signal.throwIfAborted();
        const call = callFor(toolCallId, name);
        checkReceipt(
          await backend.memoryStepFill({
            ...stepKey(),
            toolCallId,
            result,
            ...(sourceBasis && { sourceBasis: structuredClone(sourceBasis) }),
            ...(exposure && { exposure: structuredClone(exposure) }),
            ...(getCounts && {
              counts: getCounts(
                filled + 1 === expected.size ? stepNumber + 1 : null,
              ),
            }),
          }),
        );
        if (!missingExposure && missingCodexExposure(name, result, exposure)) {
          missingExposure = true;
          onMissingExposure?.();
        }
        call.result = result;
        filled++;
      } catch (error) {
        throw fail(error);
      }
    },
    async finish(step: IterationCompleteContext) {
      try {
        assertHealthy();
        if (!expected.size && !step.toolResults.length) return;
        const message = step.messages.at(-1);
        if (
          step.runId !== identity.runId ||
          step.threadId !== identity.chatSessionId ||
          step.iteration !== stepNumber ||
          message?.role !== "assistant" ||
          message.threadId !== identity.chatSessionId ||
          !message.id ||
          !expected.size ||
          step.toolResults.length !== expected.size
        )
          throw new Error("MASTRA_MEMORY_STEP_MISMATCH");
        const results = new Map(
          step.toolResults.map((result) => [providerId(result.id), result]),
        );
        const parts = (message.content.parts ?? [])
          .flatMap((part) =>
            part.type === "tool-invocation" &&
            (part.toolInvocation.state === "result" ||
              part.toolInvocation.state === "output-error")
              ? [part.toolInvocation]
              : [],
          )
          .slice(-expected.size);
        for (const [id, { name, input, result }] of expected) {
          const part = parts.find(
            (item) =>
              providerId(item.toolCallId) === id && item.toolName === name,
          );
          const completed = results.get(id);
          const output =
            part?.state === "output-error" ? part.errorText : part?.result;
          if (
            !part ||
            completed?.name !== name ||
            !sameJsonValue(part.args, input) ||
            output === undefined ||
            !sameJsonValue(completed.result, output) ||
            !sameJsonValue(
              result,
              part.state === "output-error"
                ? { type: "error-text", value: output }
                : output,
            )
          )
            throw new Error("MASTRA_MEMORY_STEP_MISMATCH");
          // 原本で照合してから、SDK が次の送信と保存に使う部品だけを短くする。
          const marker = refusedApprovalArgs?.get(id);
          if (marker && part.state === "output-error") part.args = marker;
        }
        checkReceipt(await backend.memoryStepClose(stepKey()));
        expected.clear();
      } catch (error) {
        // The SDK logs and swallows exceptions from onIterationComplete. Stop the
        // loop here and surface the failure at both the send and generate boundaries.
        fail(error);
        return { continue: false };
      }
    },
  };
}
