import type { IterationCompleteContext } from "@mastra/core/agent";
import {
  sameJsonValue,
  type AgentObserveResponse,
} from "./agentLanguageModel.js";
import type { AgentWireToolUse } from "./agentWire.js";
import type {
  MemoryStepCall,
  MemoryStepIdentity,
  ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

/** One instance per SDK generate. Only the completed iteration may release the next send. */
export function createDurableMemorySteps(
  backend: ScopedMemoryBackend,
  identity: MemoryStepIdentity,
  signal: AbortSignal,
  providerIdsBySdkId: ReadonlyMap<string, string>,
) {
  const providerId = (id: string) => providerIdsBySdkId.get(id) ?? id;
  let expected: AgentWireToolUse[] = [];
  let failure: Error | undefined;
  const sources = new Map<
    string,
    { name: string; basis: NonNullable<MemoryStepCall["sourceBasis"]> }
  >();
  const assertReady = () => {
    signal.throwIfAborted();
    if (failure) throw failure;
    if (expected.length) throw new Error("MASTRA_MEMORY_STEP_INCOMPLETE");
  };
  const observeResponse: AgentObserveResponse = (response) => {
    expected =
      response.stopReason === "tool_use"
        ? response.blocks.flatMap((block) =>
            block.type === "tool_use"
              ? [{ id: block.id, name: block.name, input: block.input }]
              : [],
          )
        : [];
    // Only this response has to identify its calls uniquely. Reject it before
    // Mastra can dispatch any tool, including an otherwise valid sibling.
    const ids = new Set(expected.map((call) => call.id));
    if (ids.has("") || ids.size !== expected.length) {
      failure = new Error("MASTRA_MEMORY_STEP_MISMATCH");
      throw failure;
    }
  };

  return {
    assertReady,
    observeResponse,
    recordSource(
      id: string,
      name: string,
      basis: NonNullable<MemoryStepCall["sourceBasis"]>,
    ) {
      sources.set(id, { name, basis: structuredClone(basis) });
    },
    async finish(step: IterationCompleteContext) {
      try {
        signal.throwIfAborted();
        if (failure) throw failure;
        if (!expected.length && !step.toolResults.length) return;
        const message = step.messages.at(-1);
        if (
          step.runId !== identity.runId ||
          step.threadId !== identity.chatSessionId ||
          message?.role !== "assistant" ||
          message.threadId !== identity.chatSessionId ||
          !message.id ||
          !expected.length ||
          step.toolResults.length !== expected.length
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
          .slice(-expected.length);
        const calls: MemoryStepCall[] = expected.map(({ id, name, input }) => {
          const part = parts.find(
            (item) =>
              providerId(item.toolCallId) === id && item.toolName === name,
          );
          const source = sources.get(id);
          const completed = results.get(id);
          const output =
            part?.state === "output-error" ? part.errorText : part?.result;
          if (
            !part ||
            completed?.name !== name ||
            (source && source.name !== name) ||
            !sameJsonValue(part.args, input) ||
            output === undefined ||
            !sameJsonValue(completed.result, output)
          ) {
            throw new Error("MASTRA_MEMORY_STEP_MISMATCH");
          }
          return {
            toolCallId: id,
            toolName: name,
            args: input,
            result:
              part.state === "output-error"
                ? { type: "error-text", value: output }
                : output,
            ...(source ? { sourceBasis: source.basis } : {}),
          };
        });
        const receipt: unknown = JSON.parse(
          await backend.memoryStepPersist({
            ...identity,
            stepNumber: step.iteration,
            sdkMessageId: message.id,
            calls,
          }),
        );
        if (
          !receipt ||
          typeof receipt !== "object" ||
          !("runId" in receipt) ||
          receipt.runId !== identity.runId ||
          !("stepNumber" in receipt) ||
          receipt.stepNumber !== step.iteration ||
          !("sdkMessageId" in receipt) ||
          receipt.sdkMessageId !== message.id
        ) {
          throw new Error("MASTRA_MEMORY_STEP_RECEIPT_MISMATCH");
        }
        expected = [];
        sources.clear();
      } catch (error) {
        // The SDK logs and swallows exceptions from onIterationComplete. Stop the
        // loop here and surface the failure at both the send and generate boundaries.
        failure =
          error instanceof Error
            ? error
            : new Error("MASTRA_MEMORY_STEP_FAILED");
        return { continue: false };
      }
    },
  };
}
