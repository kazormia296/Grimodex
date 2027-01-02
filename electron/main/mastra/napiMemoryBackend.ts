// Main 専用。renderer の command の契約（electron/shared/ipcContract.ts）には載せない（rendererIsolation の静的試験）。
import type { CheckpointExposureItem } from "../../shared/agentRunCheckpointWire.js";
import type { AnalysisReadBasisEntryV1 } from "../../shared/agentRunTypes.js";
import type { AgentWireBlock } from "./agentWire.js";

export interface MemoryStepIdentity {
  readonly runId: string;
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly turnId: string;
}

export interface MemoryStepCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly result: unknown;
  readonly sourceBasis?: readonly AnalysisReadBasisEntryV1[];
}

export interface MemoryStepRead extends MemoryStepIdentity {
  readonly stepNumber: number;
}

export interface MemoryStepInput extends MemoryStepRead {
  readonly sdkMessageId: string;
  readonly calls: readonly MemoryStepCall[];
}

export interface MemoryStepCounts {
  readonly tokensUsed: number;
  readonly limitNoticeSend: number | null;
}

export interface MemoryStepOpen extends MemoryStepRead {
  readonly counts?: MemoryStepCounts;
  readonly sdkMessageId: string;
  readonly calls: readonly Pick<
    MemoryStepCall,
    "toolCallId" | "toolName" | "args"
  >[];
  readonly response: {
    readonly blocks: readonly (
      | Exclude<AgentWireBlock, { type: "tool_use" }>
      | { type: "tool_use"; id: string }
    )[];
  };
}

export type MemoryStepFill = MemoryStepRead &
  Pick<MemoryStepCall, "toolCallId" | "result" | "sourceBasis"> & {
    readonly counts?: MemoryStepCounts;
    readonly exposure?: readonly CheckpointExposureItem[];
  };

/** Main-only typed Mastra memory commands exposed by the Native backend. */
export interface NapiMemoryBackendLike {
  memoryStepOpen(payload: MemoryStepOpen): Promise<string>;
  memoryStepFill(payload: MemoryStepFill): Promise<string>;
  memoryStepClose(payload: MemoryStepRead): Promise<string>;
  memoryStepPersist(payload: MemoryStepInput): Promise<string>;
  memoryStepRead(payload: MemoryStepRead): Promise<string>;
  memoryEmbedTexts(
    language: string,
    texts: string[],
    audit?: {
      readonly expectedWorkspacePath: string;
      readonly projectId: string;
      readonly executionId: string;
      readonly operationId: string;
      readonly parentExecutionId?: string | null;
    },
  ): Promise<string>;
  memoryThreadRead(payload: unknown): Promise<string>;
  memoryThreadWrite(payload: unknown): Promise<string>;
  memoryThreadDelete(payload: unknown): Promise<string>;
  memoryMessageRead(payload: unknown): Promise<string>;
  memoryMessageWrite(payload: unknown): Promise<string>;
  memoryMessageDelete(payload: unknown): Promise<string>;
  memoryResourceRead(payload: unknown): Promise<string>;
  memoryResourceWrite(payload: unknown): Promise<string>;
  memoryObservationalMemoryRead(payload: unknown): Promise<string>;
  memoryObservationalMemoryWrite(payload: unknown): Promise<string>;
}

/** Derived from the current test turn by Main, never from vector metadata. */
export interface MemoryRecallQueryScope {
  readonly projectId: string;
  readonly resourceId: string;
  readonly currentThreadId: string;
  readonly minScore: number;
}

/** Main-only typed Mastra vector commands exposed by the Native backend. */
export interface NapiMemoryVectorBackendLike {
  memoryVectorCreateIndex(
    indexName: string,
    dimension: number,
  ): Promise<string>;
  memoryVectorUpsert(indexName: string, vectors: unknown): Promise<string>;
  memoryVectorQuery(
    indexName: string,
    query: number[],
    topK: number,
    scope?: MemoryRecallQueryScope,
  ): Promise<string>;
  memoryVectorListIndexes(): Promise<string>;
  memoryVectorDescribeIndex(indexName: string): Promise<string>;
  memoryVectorDeleteIndex(indexName: string): Promise<string>;
  memoryVectorUpdate(
    indexName: string,
    id: string,
    vector?: number[] | null,
    metadata?: unknown,
  ): Promise<string>;
  memoryVectorDelete(indexName: string, id: string): Promise<string>;
  memoryVectorDeleteMany(indexName: string, ids: unknown): Promise<string>;
}

export type NativeMemoryBackend = NapiMemoryBackendLike &
  NapiMemoryVectorBackendLike;
const memoryScope = Symbol("Mastra Native memory scope");
export type ScopedMemoryBackend = NativeMemoryBackend & {
  readonly [memoryScope]: true;
};

// Pick only the memory methods. The real backend also has unrelated Native commands.
export function scopeMemoryBackend(
  backend: NativeMemoryBackend,
  run: (start: () => Promise<string>) => Promise<string>,
): ScopedMemoryBackend {
  const bind =
    <A extends unknown[]>(method: (...args: A) => Promise<string>) =>
    (...args: A) =>
      run(() => method.apply(backend, args));
  return {
    [memoryScope]: true,
    memoryStepOpen: bind(backend.memoryStepOpen),
    memoryStepFill: bind(backend.memoryStepFill),
    memoryStepClose: bind(backend.memoryStepClose),
    memoryStepPersist: bind(backend.memoryStepPersist),
    memoryStepRead: bind(backend.memoryStepRead),
    memoryEmbedTexts: bind(backend.memoryEmbedTexts),
    memoryThreadRead: bind(backend.memoryThreadRead),
    memoryThreadWrite: bind(backend.memoryThreadWrite),
    memoryThreadDelete: bind(backend.memoryThreadDelete),
    memoryMessageRead: bind(backend.memoryMessageRead),
    memoryMessageWrite: bind(backend.memoryMessageWrite),
    memoryMessageDelete: bind(backend.memoryMessageDelete),
    memoryResourceRead: bind(backend.memoryResourceRead),
    memoryResourceWrite: bind(backend.memoryResourceWrite),
    memoryObservationalMemoryRead: bind(backend.memoryObservationalMemoryRead),
    memoryObservationalMemoryWrite: bind(
      backend.memoryObservationalMemoryWrite,
    ),
    memoryVectorCreateIndex: bind(backend.memoryVectorCreateIndex),
    memoryVectorUpsert: bind(backend.memoryVectorUpsert),
    memoryVectorQuery: bind(backend.memoryVectorQuery),
    memoryVectorListIndexes: bind(backend.memoryVectorListIndexes),
    memoryVectorDescribeIndex: bind(backend.memoryVectorDescribeIndex),
    memoryVectorDeleteIndex: bind(backend.memoryVectorDeleteIndex),
    memoryVectorUpdate: bind(backend.memoryVectorUpdate),
    memoryVectorDelete: bind(backend.memoryVectorDelete),
    memoryVectorDeleteMany: bind(backend.memoryVectorDeleteMany),
  };
}
