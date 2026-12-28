import type { IterationCompleteContext } from "@mastra/core/agent";
import { sameJsonValue } from "./agentLanguageModel.js";
import type { AgentWireBlock } from "./agentWire.js";
import type {
  MemoryStepCall,
  MemoryStepIdentity,
  ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

type ToolResult = string | { type: "error-text"; value: string };

/** One instance per SDK generate. Only the completed iteration may release the next send. */
export function createDurableMemorySteps(
  backend: ScopedMemoryBackend,
  identity: MemoryStepIdentity,
  assistantMessageId: string,
  signal: AbortSignal,
  providerIdsBySdkId: ReadonlyMap<string, string>,
) {
  const providerId = (id: string) => providerIdsBySdkId.get(id) ?? id;
  const expected = new Map<
    string,
    {
      name: string;
      input: Record<string, unknown>;
      basis?: MemoryStepCall["sourceBasis"];
      result?: ToolResult;
    }
  >();
  let failure: Error | undefined;
  let stepNumber = 0;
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
  const assertReady = () => {
    signal.throwIfAborted();
    if (failure) throw failure;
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
    async open(blocks: readonly AgentWireBlock[]) {
      try {
        assertReady();
        const calls = blocks.flatMap((block) => {
          if (block.type !== "tool_use") return [];
          const { id, name, input } = block;
          if (!id || expected.has(id))
            throw new Error("MASTRA_MEMORY_STEP_MISMATCH");
          expected.set(id, { name, input });
          return [{ toolCallId: id, toolName: name, args: input }];
        });
        if (!calls.length) return;
        stepNumber++;
        checkReceipt(
          await backend.memoryStepOpen({
            ...stepKey(),
            sdkMessageId: assistantMessageId,
            calls,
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
    recordSource(
      id: string,
      name: string,
      basis: NonNullable<MemoryStepCall["sourceBasis"]>,
    ) {
      callFor(id, name).basis = structuredClone(basis);
    },
    async fill(toolCallId: string, name: string, result: ToolResult) {
      try {
        signal.throwIfAborted();
        const call = callFor(toolCallId, name);
        checkReceipt(
          await backend.memoryStepFill({
            ...stepKey(),
            toolCallId,
            result,
            ...(call.basis ? { sourceBasis: call.basis } : {}),
          }),
        );
        call.result = result;
      } catch (error) {
        throw fail(error);
      }
    },
    async finish(step: IterationCompleteContext) {
      try {
        signal.throwIfAborted();
        if (failure) throw failure;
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
