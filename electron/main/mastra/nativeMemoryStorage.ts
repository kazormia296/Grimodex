import type { MastraDBMessage } from "@mastra/core/agent";
import {
  assertActiveObservationsApplied,
  MemoryStorage,
  type StorageOrderBy,
} from "@mastra/core/storage";
import { parseStoredInstant } from "../../shared/parseStoredInstant.js";
import { recalledMastraApprovalError } from "../agentApprovalProtectedTools.js";
import type { NapiMemoryBackendLike } from "./napiMemoryBackend.js";

type RecordKind = "record" | "threads" | "messages" | "observations";

const dateFields: Record<RecordKind, readonly string[]> = {
  record: ["createdAt", "updatedAt"],
  threads: ["createdAt", "updatedAt"],
  messages: ["createdAt"],
  observations: [
    "createdAt",
    "updatedAt",
    "lastObservedAt",
    "lastBufferedAtTime",
  ],
};

function reviveDates(row: Record<string, unknown>, fields: readonly string[]) {
  for (const field of fields) {
    const value = row[field];
    if (typeof value === "string")
      row[field] = new Date(
        parseStoredInstant(value)?.epochMilliseconds ?? value,
      );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Convert only SDK record timestamps, leaving tool content and metadata as JSON. */
function decode<T>(
  wire: string,
  kind: RecordKind = "record",
  onRecord?: (row: Record<string, unknown>) => void,
): T {
  const result: unknown = JSON.parse(wire);
  const records =
    (kind === "messages" || kind === "threads") && isRecord(result)
      ? result[kind]
      : result;
  for (const row of Array.isArray(records) ? records : [records]) {
    if (!isRecord(row)) continue;
    onRecord?.(row);
    reviveDates(row, dateFields[kind]);
    if (kind === "observations") {
      for (const flag of [
        "isObserving",
        "isReflecting",
        "isBufferingObservation",
        "isBufferingReflection",
      ]) {
        if (row[flag] === 0 || row[flag] === 1) row[flag] = row[flag] === 1;
      }
      if (!Array.isArray(row.bufferedObservationChunks)) continue;
      for (const chunk of row.bufferedObservationChunks) {
        if (isRecord(chunk))
          reviveDates(chunk, ["createdAt", "lastObservedAt"]);
      }
    }
  }
  return result as T;
}

function unsupported(method: string): Error {
  return new Error(
    `Mastra memory storage method is not implemented: ${method}`,
  );
}

function isoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function encodeObservationalFields(fields: Record<string, unknown>) {
  const stored = { ...fields };
  if (isRecord(stored.config)) {
    const config = { ...stored.config };
    for (const role of ["observation", "reflection"]) {
      const options = config[role];
      if (!isRecord(options)) continue;
      // SDK records carry the live models and extractors. Persist data settings only.
      const { model, extractors: _extractors, ...settings } = options;
      config[role] =
        typeof model === "string" ? { ...settings, model } : settings;
    }
    stored.config = config;
  }
  // N-API's generic object conversion does not turn Date objects into ISO strings.
  return JSON.parse(JSON.stringify(stored)) as Record<string, unknown>;
}

type MessageFilter = NonNullable<
  Parameters<MemoryStorage["listMessages"]>[0]["filter"]
>;

/** N-API は Date を空の object として渡すので、期間の両端を文字列にする。 */
function nativeDateRange({
  start,
  end,
  ...bounds
}: NonNullable<MessageFilter["dateRange"]>) {
  return {
    ...bounds,
    ...(start === undefined ? {} : { start: isoDate(start) }),
    ...(end === undefined ? {} : { end: isoDate(end) }),
  };
}

function nativeOrderBy(orderBy: StorageOrderBy) {
  switch (orderBy.direction) {
    case undefined:
      return orderBy;
    case "ASC":
      return { ...orderBy, direction: "asc" };
    case "DESC":
      return { ...orderBy, direction: "desc" };
    default:
      throw new TypeError("Invalid Mastra memory sort direction");
  }
}

const generationMarkerTypes = new Set([
  "data-om-observation-start",
  "data-om-observation-end",
  "data-om-observation-failed",
  "data-om-buffering-start",
  "data-om-buffering-end",
  "data-om-buffering-failed",
  "data-om-activation",
  "data-om-status",
  "data-om-thread-update",
]);

const OM_FIELDS = new Set([
  "updatedAt",
  "lastObservedAt",
  "originType",
  "generationCount",
  "supersededBy",
  "activeObservations",
  "bufferedObservationChunks",
  "bufferedObservations",
  "bufferedObservationTokens",
  "bufferedMessageIds",
  "bufferedReflection",
  "bufferedReflectionTokens",
  "bufferedReflectionInputTokens",
  "reflectedObservationLineCount",
  "observedMessageIds",
  "observedTimezone",
  "totalTokensObserved",
  "observationTokenCount",
  "pendingMessageTokens",
  "isReflecting",
  "isObserving",
  "isBufferingObservation",
  "isBufferingReflection",
  "lastBufferedAtTokens",
  "lastBufferedAtTime",
  "config",
  "metadata",
]);

function omRecord(args: unknown[]): Record<string, unknown> {
  const [first, second] = args;
  if (first && typeof first === "object" && !Array.isArray(first)) {
    return first as Record<string, unknown>;
  }
  if (second && typeof second === "object" && !Array.isArray(second)) {
    return { ...(second as Record<string, unknown>), id: first };
  }
  return { id: first, value: second };
}

/** 1 回の保存の呼びで書かなかった行の数。本文や ID は含まない。受け手が投げても保存の結果は変わらない。 */
export interface MemorySaveOutcome {
  /** 新しい行を断った（行が削除された、または回が受け付けない）。 */
  refusedNewMessages: number;
  /**
   * 断りではなく、native が返さなかった行。本文が食い違う user の行や本文が空の行、
   * 記憶の対象でない行、作者の入力の取込み中の行など。assistant の行で作者の本文を
   * 残して部品と metadata だけを書いた場合は含まない。
   */
  skippedMessages: number;
  /** 呼びが失敗した時の、その呼びの行数。 */
  failedMessages: number;
}

/** Main-only adapter. Persistence and validation stay in the typed Native commands. */
export class NativeMemoryStorage extends MemoryStorage {
  readonly supportsObservationalMemory = true;
  readonly supportsPartialThreadUpdate = true;
  readonly supportsAtomicWorkingMemoryMerge = false;

  // Each M turn owns its adapter. Only IDs returned by a completed Native read or write
  // are durable sources. The SDK also observes live messages it has not saved yet.
  private readonly storedMessageThreads = new Map<string, string>();
  private readonly observedMessageGenerations = new Map<string, string>();
  private readonly markerGenerations = new Map<string, string>();
  private readonly replySeedDigests = new Map<string, string>();
  private readonly cursorGenerations = new Map<string, string>();

  private providerContent(content?: MastraDBMessage["content"]) {
    const ids = this.providerIdsBySdkId;
    if (!ids || !content) return content;
    const project = <T extends { toolCallId: string }>(call: T) => ({
      ...call,
      toolCallId: ids.get(call.toolCallId) ?? call.toolCallId,
    });
    const copy = { ...content };
    if (content.parts)
      copy.parts = content.parts.map((part) =>
        part.type === "tool-invocation"
          ? { ...part, toolInvocation: project(part.toolInvocation) }
          : part,
      );
    if (content.toolInvocations)
      copy.toolInvocations = content.toolInvocations.map(project);
    return copy;
  }

  private observationMessageHints(
    messageId: string,
    threadId: string | undefined,
    content: unknown,
  ) {
    const hints: Record<string, string> = Object.create(null);
    if (isRecord(content) && Array.isArray(content.parts)) {
      for (const part of content.parts as unknown[]) {
        if (
          !isRecord(part) ||
          typeof part.type !== "string" ||
          !generationMarkerTypes.has(part.type) ||
          !isRecord(part.data)
        )
          continue;
        const { cycleId, recordId } = part.data;
        if (typeof cycleId !== "string") continue;
        if (typeof recordId === "string")
          this.markerGenerations.set(cycleId, recordId);
        else if (part.type === "data-om-thread-update") {
          const generation =
            this.markerGenerations.get(cycleId) ??
            (threadId === undefined
              ? undefined
              : this.cursorGenerations.get(threadId));
          if (generation !== undefined) {
            this.markerGenerations.set(cycleId, generation);
            hints[cycleId] = generation;
          }
        }
      }
    }
    const expectedSeedDigest = this.replySeedDigests.get(messageId);
    return {
      ...(expectedSeedDigest === undefined ? {} : { expectedSeedDigest }),
      ...(Object.keys(hints).length ? { observationCycles: hints } : {}),
    };
  }

  private decodeMessages<T>(wire: string): T {
    const ids = this.providerIdsBySdkId;
    const recall = (call: unknown) => {
      if (!ids || !isRecord(call) || typeof call.toolCallId !== "string")
        return;
      const id = call.toolCallId;
      if (!ids.has(id)) ids.set(id, id);
      const refusal = recalledMastraApprovalError(call);
      if (refusal) call.errorText = refusal;
    };
    return decode<T>(wire, "messages", (row) => {
      // SDK が過去の結果を再利用しないよう、別名は今回の呼出し側に付ける。
      const { content } = row;
      if (ids && isRecord(content)) {
        if (Array.isArray(content.parts))
          for (const part of content.parts)
            if (isRecord(part) && part.type === "tool-invocation")
              recall(part.toolInvocation);
        if (Array.isArray(content.toolInvocations))
          content.toolInvocations.forEach(recall);
      }
      if (
        typeof row.id === "string" &&
        typeof row.observationSeedDigest === "string"
      ) {
        this.replySeedDigests.set(row.id, row.observationSeedDigest);
        delete row.observationSeedDigest;
      }
      if (typeof row.id === "string" && typeof row.threadId === "string")
        this.storedMessageThreads.set(row.id, row.threadId);
    });
  }

  supportsRunFencing(): false {
    return false;
  }

  constructor(
    private readonly backend: NapiMemoryBackendLike,
    private readonly projectId: string,
    private readonly assertMessagesCanBeSaved?: () => void,
    private readonly turnHistory?: {
      readonly threadId: string;
      /** `null` の回は、昔の行を読まない（履歴は画面が渡す）。 */
      readonly onUnavailable: (() => void) | null;
    },
    private readonly providerIdsBySdkId?: Map<string, string>,
    private readonly getSaveRun?: () =>
      | { runId: string; turnId: string }
      | undefined,
    private readonly onSaveOutcome?: (outcome: MemorySaveOutcome) => void,
  ) {
    super();
  }

  async dangerouslyClearAll(): Promise<void> {
    throw unsupported("dangerouslyClearAll");
  }

  async getThreadById(args: Parameters<MemoryStorage["getThreadById"]>[0]) {
    return decode<Awaited<ReturnType<MemoryStorage["getThreadById"]>>>(
      await this.backend.memoryThreadRead({ operation: "get", ...args }),
    );
  }

  async saveThread(args: Parameters<MemoryStorage["saveThread"]>[0]) {
    const { id, resourceId, title, createdAt, updatedAt, metadata } =
      args.thread;
    return decode<Awaited<ReturnType<MemoryStorage["saveThread"]>>>(
      await this.backend.memoryThreadWrite({
        operation: "save",
        thread: {
          id,
          resourceId,
          ...(title === undefined ? {} : { title }),
          createdAt: isoDate(createdAt),
          updatedAt: isoDate(updatedAt),
          ...(metadata === undefined ? {} : { metadata }),
        },
      }),
    );
  }

  async updateThread(args: Parameters<MemoryStorage["updateThread"]>[0]) {
    const { id, title, metadata } = args;
    const mastra = metadata?.mastra;
    const om = isRecord(mastra) ? mastra.om : undefined;
    const cursor = isRecord(om) ? om.lastObservedMessageCursor : undefined;
    const expectedObservationId =
      isRecord(cursor) && typeof cursor.id === "string"
        ? this.observedMessageGenerations.get(cursor.id)
        : undefined;
    if (expectedObservationId !== undefined)
      this.cursorGenerations.set(id, expectedObservationId);
    return decode<Awaited<ReturnType<MemoryStorage["updateThread"]>>>(
      await this.backend.memoryThreadWrite({
        operation: "update",
        id,
        ...(expectedObservationId === undefined
          ? {}
          : { expectedObservationId }),
        ...(title === undefined ? {} : { title }),
        ...(metadata === undefined ? {} : { metadata }),
      }),
    );
  }

  async deleteThread(args: Parameters<MemoryStorage["deleteThread"]>[0]) {
    await this.backend.memoryThreadDelete(args);
  }

  async copyThread(
    ..._args: Parameters<MemoryStorage["copyThread"]>
  ): ReturnType<MemoryStorage["copyThread"]> {
    throw unsupported("copyThread");
  }
  async cloneThread(
    ..._args: Parameters<MemoryStorage["cloneThread"]>
  ): ReturnType<MemoryStorage["cloneThread"]> {
    throw unsupported("cloneThread");
  }
  async updateThreadResourceId(
    ..._args: Parameters<MemoryStorage["updateThreadResourceId"]>
  ): ReturnType<MemoryStorage["updateThreadResourceId"]> {
    throw unsupported("updateThreadResourceId");
  }
  async listMessagesByResourceId(
    ..._args: Parameters<MemoryStorage["listMessagesByResourceId"]>
  ): ReturnType<MemoryStorage["listMessagesByResourceId"]> {
    throw unsupported("listMessagesByResourceId");
  }

  async listThreads(args: Parameters<MemoryStorage["listThreads"]>[0]) {
    const { filter, orderBy, ...pagination } = args;
    return decode<Awaited<ReturnType<MemoryStorage["listThreads"]>>>(
      await this.backend.memoryThreadRead({
        operation: "list",
        ...pagination,
        ...(orderBy === undefined ? {} : { orderBy: nativeOrderBy(orderBy) }),
        ...filter,
      }),
      "threads",
    );
  }

  async listMessages(args: Parameters<MemoryStorage["listMessages"]>[0]) {
    const { threadId, resourceId, page, perPage, orderBy, filter, include } =
      args;
    type Page = Awaited<ReturnType<MemoryStorage["listMessages"]>>;
    if (
      this.turnHistory &&
      threadId === this.turnHistory.threadId &&
      resourceId !== undefined &&
      filter === undefined &&
      include === undefined &&
      args.includeTotal === false &&
      orderBy?.direction === "DESC" &&
      typeof perPage === "number"
    ) {
      const { onUnavailable } = this.turnHistory;
      if (!onUnavailable)
        return {
          messages: [],
          total: 0,
          page: page ?? 0,
          perPage,
          hasMore: false,
        };
      const { historyUnavailable, ...result } = this.decodeMessages<
        Page & { historyUnavailable?: true }
      >(
        await this.backend.memoryMessageRead({
          operation: "turnHistory",
          projectId: this.projectId,
          threadId,
          resourceId,
          page: page ?? 0,
          perPage,
        }),
      );
      if (historyUnavailable === true) onUnavailable();
      return result;
    }
    return this.decodeMessages<
      Awaited<ReturnType<MemoryStorage["listMessages"]>>
    >(
      await this.backend.memoryMessageRead({
        operation: "list",
        threadId,
        ...(resourceId === undefined ? {} : { resourceId }),
        ...(page === undefined ? {} : { page }),
        ...(perPage === undefined ? {} : { perPage }),
        ...(orderBy === undefined ? {} : { orderBy: nativeOrderBy(orderBy) }),
        ...(filter?.dateRange === undefined
          ? {}
          : { dateRange: nativeDateRange(filter.dateRange) }),
        ...(filter?.metadata === undefined
          ? {}
          : { metadata: filter.metadata }),
        ...(include?.length ? { include } : {}),
      }),
    );
  }

  async listMessagesById(
    args: Parameters<MemoryStorage["listMessagesById"]>[0],
  ) {
    return this.decodeMessages<
      Awaited<ReturnType<MemoryStorage["listMessagesById"]>>
    >(await this.backend.memoryMessageRead({ operation: "byId", ...args }));
  }

  async saveMessages(args: Parameters<MemoryStorage["saveMessages"]>[0]) {
    this.assertMessagesCanBeSaved?.();
    let wire: string;
    try {
      wire = await this.backend.memoryMessageWrite({
        operation: "save",
        ...this.getSaveRun?.(),
        messages: args.messages.map((message) => {
          const isInjected = (
            message as typeof message & { isInjected?: boolean }
          ).isInjected;
          const content = this.providerContent(message.content);
          return {
            id: message.id,
            threadId: message.threadId,
            role: message.role,
            createdAt: isoDate(message.createdAt),
            content,
            ...this.observationMessageHints(
              message.id,
              message.threadId,
              content,
            ),
            ...(this.storedMessageThreads.has(message.id)
              ? { previouslyStored: true }
              : {}),
            ...(isInjected === undefined ? {} : { isInjected }),
          };
        }),
      });
    } catch (error) {
      this.reportSaveOutcome({
        refusedNewMessages: 0,
        skippedMessages: 0,
        failedMessages: args.messages.length,
      });
      throw error;
    }
    const saved =
      this.decodeMessages<Awaited<ReturnType<MemoryStorage["saveMessages"]>>>(
        wire,
      );
    if (this.onSaveOutcome) {
      const { refusedNewMessages = 0 } = JSON.parse(wire) as {
        refusedNewMessages?: number;
      };
      this.reportSaveOutcome({
        refusedNewMessages,
        skippedMessages:
          args.messages.length - saved.messages.length - refusedNewMessages,
        failedMessages: 0,
      });
    }
    return saved;
  }

  /** 受け手の失敗で、保存の結果（戻り値・例外）を変えない。 */
  private reportSaveOutcome(outcome: MemorySaveOutcome) {
    try {
      this.onSaveOutcome?.(outcome);
    } catch (error) {
      console.warn("memory save outcome listener failed", error);
    }
  }

  async updateMessages(args: Parameters<MemoryStorage["updateMessages"]>[0]) {
    return this.decodeMessages<
      Awaited<ReturnType<MemoryStorage["updateMessages"]>>
    >(
      await this.backend.memoryMessageWrite({
        operation: "update",
        messages: args.messages.map(({ id, content: sdkContent }) => {
          const content = this.providerContent(sdkContent);
          return {
            id,
            content,
            ...this.observationMessageHints(
              id,
              this.storedMessageThreads.get(id),
              content,
            ),
          };
        }),
      }),
    );
  }

  async deleteMessages(
    ...args: Parameters<MemoryStorage["deleteMessages"]>
  ): Promise<void> {
    await this.backend.memoryMessageDelete({ messageIds: args[0] });
  }

  async getProjectResource() {
    return decode<Awaited<ReturnType<MemoryStorage["getResourceById"]>>>(
      await this.backend.memoryResourceRead({
        operation: "get",
        projectId: this.projectId,
      }),
    );
  }

  async getResourceById(args: Parameters<MemoryStorage["getResourceById"]>[0]) {
    const resource = await this.getProjectResource();
    return resource?.id === args.resourceId ? resource : null;
  }

  async saveResource(args: Parameters<MemoryStorage["saveResource"]>[0]) {
    const { id, workingMemory, metadata } = args.resource;
    return decode<Awaited<ReturnType<MemoryStorage["saveResource"]>>>(
      await this.backend.memoryResourceWrite({
        operation: "save",
        id,
        projectId: this.projectId,
        ...(workingMemory === undefined ? {} : { workingMemory }),
        ...(metadata === undefined ? {} : { metadata }),
      }),
    );
  }

  async updateResource(args: Parameters<MemoryStorage["updateResource"]>[0]) {
    const { resourceId, workingMemory, metadata } = args;
    return decode<Awaited<ReturnType<MemoryStorage["updateResource"]>>>(
      await this.backend.memoryResourceWrite({
        operation: "update",
        id: resourceId,
        ...(workingMemory === undefined ? {} : { workingMemory }),
        ...(metadata === undefined ? {} : { metadata }),
      }),
    );
  }

  async mergeResourceWorkingMemory(
    args: Parameters<MemoryStorage["mergeResourceWorkingMemory"]>[0],
  ) {
    const resource = await this.getResourceById({
      resourceId: args.resourceId,
    });
    return this.updateResource({
      resourceId: args.resourceId,
      workingMemory: args.merge(resource?.workingMemory),
    });
  }

  async getObservationalMemory(
    ...args: Parameters<MemoryStorage["getObservationalMemory"]>
  ): ReturnType<MemoryStorage["getObservationalMemory"]> {
    return this.readObservationalMemory("get", args) as ReturnType<
      MemoryStorage["getObservationalMemory"]
    >;
  }
  async getObservationalMemoryHistory(
    ...args: Parameters<MemoryStorage["getObservationalMemoryHistory"]>
  ): ReturnType<MemoryStorage["getObservationalMemoryHistory"]> {
    return this.readObservationalMemory("history", args) as ReturnType<
      MemoryStorage["getObservationalMemoryHistory"]
    >;
  }
  async initializeObservationalMemory(
    ...args: Parameters<MemoryStorage["initializeObservationalMemory"]>
  ): ReturnType<MemoryStorage["initializeObservationalMemory"]> {
    return this.saveObservationalMemory(args[0]) as ReturnType<
      MemoryStorage["initializeObservationalMemory"]
    >;
  }
  async updateActiveObservations(
    input: Parameters<MemoryStorage["updateActiveObservations"]>[0],
  ): ReturnType<MemoryStorage["updateActiveObservations"]> {
    assertActiveObservationsApplied(
      await this.commitActiveObservations(input),
      input.id,
    );
  }
  async commitActiveObservations(
    input: Parameters<MemoryStorage["commitActiveObservations"]>[0],
  ): ReturnType<MemoryStorage["commitActiveObservations"]> {
    const storedSources = (input.observedMessageIds ?? []).flatMap((id) => {
      const threadId = this.storedMessageThreads.get(id);
      return threadId === undefined ? [] : [{ id, threadId }];
    });
    const result = JSON.parse(
      await this.backend.memoryObservationalMemoryWrite({
        operation: "observe",
        ...(storedSources.length ? { storedSources } : {}),
        projectId: this.projectId,
        id: input.id,
        observations: input.observations,
        tokenCount: input.tokenCount,
        lastObservedAt: input.lastObservedAt.toISOString(),
        expectedActiveObservations: input.expectedActiveObservations,
        observedMessageIds: input.observedMessageIds,
        observedTimezone: input.observedTimezone,
      }),
    ) as Awaited<ReturnType<MemoryStorage["commitActiveObservations"]>>;
    if (result.applied) {
      for (const messageId of input.observedMessageIds ?? [])
        this.observedMessageGenerations.set(messageId, input.id);
    }
    return result;
  }
  async updateBufferedObservations(
    ...args: Parameters<MemoryStorage["updateBufferedObservations"]>
  ): ReturnType<MemoryStorage["updateBufferedObservations"]> {
    return this.updateObservationalMemory(args) as ReturnType<
      MemoryStorage["updateBufferedObservations"]
    >;
  }
  async appendBufferedObservations(
    ...args: Parameters<MemoryStorage["appendBufferedObservations"]>
  ): ReturnType<MemoryStorage["appendBufferedObservations"]> {
    return this.updateObservationalMemory(args) as ReturnType<
      MemoryStorage["appendBufferedObservations"]
    >;
  }
  async swapBufferedToActive(
    ...args: Parameters<MemoryStorage["swapBufferedToActive"]>
  ): ReturnType<MemoryStorage["swapBufferedToActive"]> {
    return this.updateObservationalMemory(args) as ReturnType<
      MemoryStorage["swapBufferedToActive"]
    >;
  }
  async createReflectionGeneration(
    input: Parameters<MemoryStorage["createReflectionGeneration"]>[0],
  ): ReturnType<MemoryStorage["createReflectionGeneration"]> {
    const { currentRecord, reflection, tokenCount, newRecordId } = input;
    const wire = await this.backend.memoryObservationalMemoryWrite({
      operation: "reflect",
      id: currentRecord.id,
      threadId: currentRecord.threadId,
      resourceId: currentRecord.resourceId,
      snapshotObservations: currentRecord.activeObservations,
      snapshotTokenCount: currentRecord.observationTokenCount,
      reflection,
      tokenCount,
      newRecordId,
    });
    // The SDK returns the original snapshot when it was cleared during reflection.
    return (
      decode<typeof currentRecord | null>(wire, "observations") ?? currentRecord
    );
  }
  async updateBufferedReflection(
    ...args: Parameters<MemoryStorage["updateBufferedReflection"]>
  ): ReturnType<MemoryStorage["updateBufferedReflection"]> {
    return this.updateObservationalMemoryVoid(args);
  }
  async swapBufferedReflectionToActive(
    ...args: Parameters<MemoryStorage["swapBufferedReflectionToActive"]>
  ): ReturnType<MemoryStorage["swapBufferedReflectionToActive"]> {
    return this.updateObservationalMemory(args) as ReturnType<
      MemoryStorage["swapBufferedReflectionToActive"]
    >;
  }
  async setReflectingFlag(
    ...args: Parameters<MemoryStorage["setReflectingFlag"]>
  ): ReturnType<MemoryStorage["setReflectingFlag"]> {
    return this.updateObservationalMemoryVoid(args, "isReflecting");
  }
  async setObservingFlag(
    ...args: Parameters<MemoryStorage["setObservingFlag"]>
  ): ReturnType<MemoryStorage["setObservingFlag"]> {
    return this.updateObservationalMemoryVoid(args, "isObserving");
  }
  async setBufferingObservationFlag(
    ...args: Parameters<MemoryStorage["setBufferingObservationFlag"]>
  ): ReturnType<MemoryStorage["setBufferingObservationFlag"]> {
    return this.updateObservationalMemoryVoid(args, "isBufferingObservation");
  }
  async setBufferingReflectionFlag(
    ...args: Parameters<MemoryStorage["setBufferingReflectionFlag"]>
  ): ReturnType<MemoryStorage["setBufferingReflectionFlag"]> {
    return this.updateObservationalMemoryVoid(args, "isBufferingReflection");
  }
  async insertObservationalMemoryRecord(
    ...args: Parameters<MemoryStorage["insertObservationalMemoryRecord"]>
  ): ReturnType<MemoryStorage["insertObservationalMemoryRecord"]> {
    return this.saveObservationalMemoryVoid(args[0]);
  }
  async clearObservationalMemory(
    ...args: Parameters<MemoryStorage["clearObservationalMemory"]>
  ): ReturnType<MemoryStorage["clearObservationalMemory"]> {
    const [threadId, resourceId] = args;
    return this.writeObservationalMemoryVoid({
      operation: "clear",
      threadId,
      resourceId,
    });
  }
  async setPendingMessageTokens(
    ...args: Parameters<MemoryStorage["setPendingMessageTokens"]>
  ): ReturnType<MemoryStorage["setPendingMessageTokens"]> {
    return this.updateObservationalMemoryVoid(args, "pendingMessageTokens");
  }
  async updateObservationalMemoryConfig(
    ...args: Parameters<MemoryStorage["updateObservationalMemoryConfig"]>
  ): ReturnType<MemoryStorage["updateObservationalMemoryConfig"]> {
    return this.updateObservationalMemoryVoid(args, "config");
  }

  private readObservationalMemory(
    operation: "get" | "history",
    args: unknown[],
  ) {
    const [threadId, resourceId, limit] = args;
    return this.backend
      .memoryObservationalMemoryRead({
        operation,
        threadId: threadId ?? undefined,
        resourceId,
        ...(operation === "history" && limit !== undefined ? { limit } : {}),
      })
      .then((wire) => decode(wire, "observations"));
  }

  private saveObservationalMemory(record: unknown) {
    const value =
      record && typeof record === "object" && "record" in record
        ? (record as { record: unknown }).record
        : record;
    return this.backend
      .memoryObservationalMemoryWrite({
        operation: "save",
        record: isRecord(value) ? encodeObservationalFields(value) : value,
      })
      .then((wire) => decode(wire, "observations"));
  }

  private updateObservationalMemory(args: unknown[], field?: string) {
    const { id, value, ...values } = omRecord(args);
    const fields = Object.fromEntries(
      Object.entries(values).filter(([key]) => OM_FIELDS.has(key)),
    );
    if (field && !Object.hasOwn(fields, field))
      fields[field] = value ?? args[1];
    return this.backend
      .memoryObservationalMemoryWrite({
        operation: "update",
        id,
        fields: encodeObservationalFields(fields),
      })
      .then((wire) => decode(wire, "observations"));
  }

  private async updateObservationalMemoryVoid(
    args: unknown[],
    field?: string,
  ): Promise<void> {
    await this.updateObservationalMemory(args, field);
  }

  private async saveObservationalMemoryVoid(record: unknown): Promise<void> {
    await this.saveObservationalMemory(record);
  }

  private async writeObservationalMemoryVoid(request: unknown): Promise<void> {
    JSON.parse(await this.backend.memoryObservationalMemoryWrite(request));
  }
}
