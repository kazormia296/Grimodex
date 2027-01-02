import { InMemoryMemory } from "@mastra/core/storage";
import { MessageList, type MastraDBMessage } from "@mastra/core/agent";
import { describe, expect, it, vi } from "vitest";
import { aliasLiveToolCalls } from "./agentLanguageModel.js";
import type { NapiMemoryBackendLike } from "./napiMemoryBackend.js";
import { NativeMemoryStorage } from "./nativeMemoryStorage.js";

const json = (value: unknown) => JSON.stringify(value);
const getSaveRun = () => ({ runId: "run", turnId: "turn" });

function mockedStorage(ids?: Map<string, string>) {
  const calls: Array<[string, unknown]> = [];
  const result = {
    id: "x",
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    messages: [],
    threads: [],
  };
  const method = (name: string) =>
    vi.fn(async (payload: unknown) => {
      calls.push([name, payload]);
      if (
        name === "omWrite" &&
        (payload as { operation?: string }).operation === "observe"
      )
        return json({ applied: true });
      return json(result);
    });
  const backend = {
    memoryThreadRead: method("threadRead"),
    memoryThreadWrite: method("threadWrite"),
    memoryThreadDelete: method("threadDelete"),
    memoryMessageRead: method("messageRead"),
    memoryMessageWrite: method("messageWrite"),
    memoryMessageDelete: method("messageDelete"),
    memoryResourceRead: method("resourceRead"),
    memoryResourceWrite: method("resourceWrite"),
    memoryObservationalMemoryRead: method("omRead"),
    memoryObservationalMemoryWrite: method("omWrite"),
  } as unknown as NapiMemoryBackendLike;
  const storage = new NativeMemoryStorage(
    backend,
    "p1",
    undefined,
    undefined,
    ids,
    getSaveRun,
  );
  return { calls, backend, storage };
}

describe("NativeMemoryStorage", () => {
  it("保存の呼びごとに、断った数と書かなかった数を分けて知らせる", async () => {
    const { backend } = mockedStorage();
    const outcomes: unknown[] = [];
    const storage = new NativeMemoryStorage(
      backend,
      "p1",
      undefined,
      undefined,
      undefined,
      getSaveRun,
      (outcome) => outcomes.push(outcome),
    );
    const row = (id: string) => ({
      id,
      threadId: "t1",
      role: "assistant" as const,
      createdAt: new Date(0),
      content: { format: 2 as const, parts: [] },
    });
    vi.mocked(backend.memoryMessageWrite).mockResolvedValueOnce(
      json({ messages: [], refusedNewMessages: 1 }),
    );
    await storage.saveMessages({ messages: [row("gone"), row("edited")] });
    const failure = new Error("disk full");
    vi.mocked(backend.memoryMessageWrite).mockRejectedValueOnce(failure);
    await expect(
      storage.saveMessages({ messages: [row("lost")] }),
    ).rejects.toBe(failure);
    expect(outcomes).toEqual([
      { refusedNewMessages: 1, skippedMessages: 1, failedMessages: 0 },
      { refusedNewMessages: 0, skippedMessages: 0, failedMessages: 1 },
    ]);
  });

  it("受け手が投げても、保存の結果と例外は変わらない", async () => {
    const { backend } = mockedStorage();
    const storage = new NativeMemoryStorage(
      backend,
      "p1",
      undefined,
      undefined,
      undefined,
      getSaveRun,
      () => {
        throw new Error("listener");
      },
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(backend.memoryMessageWrite).mockResolvedValueOnce(
      json({ messages: [] }),
    );
    await expect(storage.saveMessages({ messages: [] })).resolves.toMatchObject(
      { messages: [] },
    );
    const failure = new Error("disk full");
    vi.mocked(backend.memoryMessageWrite).mockRejectedValueOnce(failure);
    await expect(storage.saveMessages({ messages: [] })).rejects.toBe(failure);
  });

  it("only degrades the bound history list and keeps writes and other refusals terminal", async () => {
    const { backend } = mockedStorage();
    const onUnavailable = vi.fn();
    const storage = new NativeMemoryStorage(
      backend,
      "p1",
      undefined,
      { threadId: "t1", onUnavailable },
      undefined,
      getSaveRun,
    );
    const read = {
      threadId: "t1",
      resourceId: "r1",
      includeTotal: false,
      orderBy: { field: "createdAt", direction: "DESC" },
    } as const;
    const nativePage = {
      messages: [],
      page: 0,
      perPage: 10,
      total: 1,
      hasMore: false,
    };
    const bounded = { ...read, perPage: 10 };
    const refused = new Error("CHAT_WRITE_REFUSED:scope-mismatch");
    vi.mocked(backend.memoryMessageRead).mockRejectedValue(refused);
    for (const change of [
      { threadId: "other" },
      { resourceId: undefined },
      { includeTotal: true },
      { filter: { metadata: { pinned: true } } },
    ]) {
      await expect(
        storage.listMessages({ ...bounded, ...change }),
      ).rejects.toBe(refused);
      expect(backend.memoryMessageRead).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: "list" }),
      );
    }
    await expect(storage.listMessages(bounded)).rejects.toBe(refused);
    vi.mocked(backend.memoryMessageWrite).mockRejectedValue(refused);
    await expect(storage.saveMessages({ messages: [] })).rejects.toBe(refused);
    expect(onUnavailable).not.toHaveBeenCalled();
    vi.mocked(backend.memoryMessageRead).mockResolvedValue(
      json({ ...nativePage, historyUnavailable: true }),
    );
    await expect(storage.listMessages(bounded)).resolves.toEqual(nativePage);
    expect(backend.memoryMessageRead).toHaveBeenLastCalledWith({
      operation: "turnHistory",
      projectId: "p1",
      threadId: "t1",
      resourceId: "r1",
      page: 0,
      perPage: 10,
    });
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith();
  });

  it("preserves tool arguments, results and metadata bytes when rebuilding the next SDK prompt", async () => {
    const { storage, backend } = mockedStorage();
    const message: MastraDBMessage = {
      id: "m1",
      role: "assistant",
      threadId: "t1",
      createdAt: new Date("2026-11-27T00:00:00Z"),
      content: {
        format: 2,
        metadata: { updatedAt: "draft" },
        parts: [
          {
            type: "tool-invocation",
            createdAt: 123,
            updatedAt: 456,
            toolInvocation: {
              state: "result",
              toolName: "lookup",
              toolCallId: "call-1",
              args: {
                createdAt: "before publication",
                nested: [{ updatedAt: "2026-11-27" }],
              },
              result: { updatedAt: "draft result" },
            },
          },
        ],
      },
    };
    const page = json({ messages: [message] });
    vi.mocked(backend.memoryMessageRead).mockResolvedValue(page);
    vi.mocked(backend.memoryMessageWrite)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(json([message]));
    const batches = [
      (await storage.listMessages({ threadId: "t1" })).messages,
      (await storage.listMessagesById({ messageIds: ["m1"] })).messages,
      (await storage.saveMessages({ messages: [message] })).messages,
      await storage.updateMessages({
        messages: [{ id: "m1", content: message.content }],
      }),
    ];
    async function nextPrompt(rows: MastraDBMessage[]) {
      return json(
        await new MessageList().add(rows, "memory").get.all.aiV7.llmPrompt(),
      );
    }
    const expected = await nextPrompt([message]);
    expect(expected).toContain("before publication");
    expect(expected).toContain("draft result");
    for (const rows of batches) {
      expect(rows[0]?.createdAt).toEqual(message.createdAt);
      expect(rows[0]?.content).toStrictEqual(message.content);
      expect(await nextPrompt(rows)).toBe(expected);
    }
  });

  function issueAlias(ids: Map<string, string>, id: string, step: number) {
    const { sdkIds } = aliasLiveToolCalls(
      [{ type: "tool_use", id, name: "lookup", input: {} }],
      ids,
      step,
    );
    return sdkIds.get(id)!;
  }

  it("issues different aliases at the same position in separate turns", () => {
    const first = issueAlias(new Map(), "u2c_live", 1);
    const second = issueAlias(new Map(), "u2c_live", 1);
    expect(first).not.toBe(second);
    for (const id of [first, second]) expect(id).toMatch(/^u2c_l1_0_/);
  });

  it.each(["save", "update"] as const)(
    "restores only the alias appended to a loaded row on %s",
    async (operation) => {
      const ids = new Map<string, string>();
      const { backend, storage } = mockedStorage(ids);
      issueAlias(ids, "X", 1);
      const alias = issueAlias(ids, "X", 2);
      const past = row(["u2c_l2_0"]);
      vi.mocked(backend.memoryMessageRead).mockResolvedValue(
        json({ messages: [past] }),
      );
      const { messages } = await storage.listMessages({ threadId: "t1" });
      const appended = {
        ...messages[0]!,
        content: row(["u2c_l2_0", alias]).content,
      };
      if (operation === "save")
        await storage.saveMessages({ messages: [appended] });
      else await storage.updateMessages({ messages: [appended] });
      expect(backend.memoryMessageWrite).toHaveBeenCalledWith({
        operation,
        ...(operation === "save" ? getSaveRun() : {}),
        messages: [
          expect.objectContaining({
            id: past.id,
            content: row(["u2c_l2_0", "X"]).content,
          }),
        ],
      });
    },
  );

  function row(ids: string[], alias?: string): MastraDBMessage {
    const toolInvocations = ids.map((toolCallId, index) => ({
      state: "result" as const,
      toolName: "lookup",
      toolCallId,
      args: alias ? { toolCallId: alias } : { index },
      result: alias ? { toolCallId: alias } : `R${index}`,
    }));
    return {
      id: "live",
      threadId: "t1",
      role: "assistant",
      createdAt: new Date(0),
      content: {
        format: 2,
        parts: toolInvocations.map((toolInvocation) => ({
          type: "tool-invocation",
          toolInvocation,
        })),
        toolInvocations,
      },
    };
  }

  it("reserves IDs from either history representation without replacing live mappings", async () => {
    const ids = new Map([["sdk", "provider"]]);
    const { storage, backend } = mockedStorage(ids);
    const past = row(["parts", "sdk"]);
    past.content.toolInvocations = row(["legacy"]).content.toolInvocations;
    vi.mocked(backend.memoryMessageRead).mockResolvedValue(
      json({ messages: [past] }),
    );
    const { messages } = await storage.listMessagesById({
      messageIds: [past.id],
    });
    expect(messages).toStrictEqual([past]);
    expect(ids).toEqual(
      new Map([
        ["sdk", "provider"],
        ["parts", "parts"],
        ["legacy", "legacy"],
      ]),
    );
  });

  it.each([false, true])(
    "preserves a provider ID added before byId writeback (failed write: %s)",
    async (failWrite) => {
      const ids = new Map<string, string>();
      const { backend, storage } = mockedStorage(ids);
      const updated = row(["past", "u2c_l2_0"]);
      vi.mocked(backend.memoryMessageRead)
        .mockResolvedValueOnce(json({ messages: [row(["past"])] }))
        .mockResolvedValueOnce(json({ messages: [updated] }));
      await storage.listMessages({ threadId: "t1" });
      issueAlias(ids, "X", 1);
      const alias = issueAlias(ids, "X", 2);
      if (failWrite) {
        const failure = new Error("write failed");
        vi.mocked(backend.memoryMessageWrite).mockRejectedValueOnce(failure);
        await expect(
          storage.updateMessages({ messages: [row(["past", alias])] }),
        ).rejects.toBe(failure);
      }
      const { messages } = await storage.listMessagesById({
        messageIds: [updated.id],
      });
      await storage.updateMessages({ messages });
      expect(backend.memoryMessageWrite).toHaveBeenLastCalledWith({
        operation: "update",
        messages: [{ id: updated.id, content: updated.content }],
      });
    },
  );

  it("restores only invocation IDs once across save, update and byId writeback", async () => {
    const ids = new Map<string, string>();
    const { backend, storage } = mockedStorage(ids);
    issueAlias(ids, "X", 1);
    const alias = issueAlias(ids, "X", 2);
    const third = issueAlias(ids, "u2c_l2_0", 3);
    const sdk = row(["X", alias, third], alias);
    const stored = row(["X", "X", "u2c_l2_0"], alias);
    const page = json({ messages: [stored] });
    vi.mocked(backend.memoryMessageRead).mockResolvedValue(page);
    const write = vi
      .mocked(backend.memoryMessageWrite)
      .mockResolvedValueOnce(page)
      .mockResolvedValue(json([stored]));
    const saved = await storage.saveMessages({ messages: [sdk] });
    const read = await storage.listMessagesById({ messageIds: [sdk.id] });
    for (const messages of [[sdk], saved.messages, read.messages]) {
      await storage.updateMessages({ messages });
    }
    expect(sdk).toEqual(row(["X", alias, third], alias));
    expect(write.mock.calls).toHaveLength(4);
    for (const [payload] of write.mock.calls) {
      expect(payload).toMatchObject({
        messages: [{ content: stored.content }],
      });
    }
  });

  it("preserves thread and resource metadata including the SDK string cursor", async () => {
    const { storage, backend } = mockedStorage();
    const timestamp = "2026-11-27T00:00:00.000Z";
    const metadata = {
      mastra: {
        om: { lastObservedMessageCursor: { id: "m1", createdAt: timestamp } },
      },
      updatedAt: "draft",
    };
    const row = {
      id: "r1",
      metadata,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    vi.mocked(backend.memoryThreadRead)
      .mockResolvedValueOnce(json(row))
      .mockResolvedValueOnce(json({ threads: [row] }));
    vi.mocked(backend.memoryResourceRead).mockResolvedValue(json(row));
    const results = [
      await storage.getThreadById({ threadId: "r1" }),
      (await storage.listThreads({})).threads[0],
      await storage.getResourceById({ resourceId: "r1" }),
    ];
    for (const result of results) {
      expect(result).toEqual({
        ...row,
        createdAt: new Date(timestamp),
        updatedAt: new Date(timestamp),
      });
    }
  });

  it("revives observational memory cursors and chunk dates and preserves extracted JSON", async () => {
    const { storage, backend } = mockedStorage();
    const timestamp = "2026-11-27T12:34:56.000Z";
    const extractedValues = {
      createdAt: "rough draft",
      nested: [{ updatedAt: timestamp }],
    };
    const chunk = {
      createdAt: timestamp,
      lastObservedAt: timestamp,
      extractedValues,
    };
    const row = {
      createdAt: " 2026-11-27 12:34:56.000000000 ",
      updatedAt: "2016-12-31T23:59:60.125Z",
      lastObservedAt: timestamp,
      lastBufferedAtTime: timestamp,
      bufferedObservationChunks: [chunk],
      metadata: extractedValues,
      config: extractedValues,
    };
    vi.mocked(backend.memoryObservationalMemoryRead)
      .mockResolvedValueOnce(json(row))
      .mockResolvedValueOnce(json([{ ...row, lastBufferedAtTime: null }]));
    vi.mocked(backend.memoryObservationalMemoryWrite).mockResolvedValue(
      json(row),
    );
    const date = new Date(timestamp);
    const expected = {
      ...row,
      createdAt: date,
      updatedAt: new Date("2016-12-31T23:59:59.125Z"),
      lastObservedAt: date,
      lastBufferedAtTime: date,
      bufferedObservationChunks: [
        { ...chunk, createdAt: date, lastObservedAt: date },
      ],
    };
    expect(await storage.getObservationalMemory(null, "r1")).toStrictEqual(
      expected,
    );
    expect(
      await storage.getObservationalMemoryHistory(null, "r1"),
    ).toStrictEqual([{ ...expected, lastBufferedAtTime: null }]);
    expect(
      await storage.initializeObservationalMemory({
        threadId: null,
        resourceId: "r1",
        scope: "resource",
        config: {},
      }),
    ).toStrictEqual(expected);
  });

  it.each([
    ["ASC", "asc"],
    ["DESC", "desc"],
  ] as const)(
    "maps %s on both thread and message reads",
    async (direction, expected) => {
      const { storage, calls } = mockedStorage();
      await storage.listThreads({
        filter: { resourceId: "r1" },
        orderBy: { field: "updatedAt", direction },
      });
      await storage.listMessages({
        threadId: "t1",
        orderBy: { field: "createdAt", direction },
      });
      expect(calls).toEqual([
        [
          "threadRead",
          {
            operation: "list",
            resourceId: "r1",
            orderBy: { field: "updatedAt", direction: expected },
          },
        ],
        [
          "messageRead",
          {
            operation: "list",
            threadId: "t1",
            orderBy: { field: "createdAt", direction: expected },
          },
        ],
      ]);
    },
  );

  it("rejects unrecognized sort directions before reading Native memory", async () => {
    const { storage, calls } = mockedStorage();
    await expect(
      storage.listMessages({
        threadId: "t1",
        orderBy: { direction: "ascending" as never },
      }),
    ).rejects.toThrow("Invalid Mastra memory sort direction");
    expect(calls).toEqual([]);
  });

  it("maps supported methods to typed N-API payloads and decodes results", async () => {
    const { calls, storage } = mockedStorage();
    const thread = {
      id: "t1",
      resourceId: "r1",
      title: "title",
      createdAt: new Date("2026-11-27T00:00:00.000Z"),
      updatedAt: new Date("2026-11-27T00:00:00.000Z"),
    };
    const messages = [
      {
        id: "m1",
        threadId: "t1",
        role: "user" as const,
        createdAt: new Date("2026-11-27T00:00:00.000Z"),
        content: { text: "hello" } as never,
      },
    ];

    await storage.getThreadById({ threadId: "t1", resourceId: "r1" });
    await storage.saveThread({ thread: thread as never });
    await storage.updateThread({ id: "t1", metadata: { k: "v" } });
    await storage.deleteThread({ threadId: "t1" });
    await storage.listThreads({
      filter: { resourceId: "r1", metadata: { k: "v" } },
    });
    await storage.listMessages({ threadId: "t1", page: 0, perPage: 40 });
    await storage.listMessagesById({ messageIds: ["m1"] });
    await storage.saveMessages({ messages });
    await storage.updateMessages({
      messages: [{ id: "m1", content: { text: "updated" } as never }],
    });
    await storage.deleteMessages(["m1"]);
    await storage.getResourceById({ resourceId: "r1" });
    await storage.saveResource({
      resource: {
        id: "r1",
        workingMemory: "wm",
        metadata: { k: "v" },
        createdAt: new Date("2026-11-27T00:00:00.000Z"),
        updatedAt: new Date("2026-11-27T00:00:00.000Z"),
      } as never,
    });
    await storage.updateResource({ resourceId: "r1", workingMemory: "wm2" });

    expect(calls).toEqual([
      ["threadRead", { operation: "get", threadId: "t1", resourceId: "r1" }],
      [
        "threadWrite",
        {
          operation: "save",
          thread: {
            ...thread,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
          },
        },
      ],
      ["threadWrite", { operation: "update", id: "t1", metadata: { k: "v" } }],
      ["threadDelete", { threadId: "t1" }],
      [
        "threadRead",
        { operation: "list", resourceId: "r1", metadata: { k: "v" } },
      ],
      [
        "messageRead",
        { operation: "list", threadId: "t1", page: 0, perPage: 40 },
      ],
      ["messageRead", { operation: "byId", messageIds: ["m1"] }],
      [
        "messageWrite",
        {
          operation: "save",
          ...getSaveRun(),
          messages: [{ ...messages[0], createdAt: "2026-11-27T00:00:00.000Z" }],
        },
      ],
      [
        "messageWrite",
        {
          operation: "update",
          messages: [{ id: "m1", content: { text: "updated" } }],
        },
      ],
      ["messageDelete", { messageIds: ["m1"] }],
      ["resourceRead", { operation: "get", projectId: "p1" }],
      [
        "resourceWrite",
        {
          operation: "save",
          id: "r1",
          projectId: "p1",
          workingMemory: "wm",
          metadata: { k: "v" },
        },
      ],
      [
        "resourceWrite",
        { operation: "update", id: "r1", workingMemory: "wm2" },
      ],
    ]);
    await expect(storage.getThreadById({ threadId: "t1" })).resolves.toEqual({
      id: "x",
      createdAt: new Date("2026-11-27T00:00:00.000Z"),
      updatedAt: new Date("2026-11-27T00:00:00.000Z"),
      messages: [],
      threads: [],
    });
  });

  it("supports a resource merge without claiming atomicity", async () => {
    const { calls, storage } = mockedStorage();
    await storage.mergeResourceWorkingMemory({
      resourceId: "r1",
      merge: (current) => `${current ?? ""}!`,
    });
    expect(calls).toEqual([
      ["resourceRead", { operation: "get", projectId: "p1" }],
      ["resourceWrite", { operation: "update", id: "r1", workingMemory: "!" }],
    ]);
    expect(storage.supportsAtomicWorkingMemoryMerge).toBe(false);
  });

  it("maps OM reads and writes while keeping global clear unsupported", async () => {
    const { calls, storage } = mockedStorage();
    expect(storage.supportsObservationalMemory).toBe(true);
    await expect(
      storage.getThreadById({ threadId: "t1" }),
    ).resolves.toBeTruthy();
    await storage.getResourceById({ resourceId: "r1" });
    await storage.getObservationalMemory(null, "r1");
    await storage.getObservationalMemoryHistory(null, "r1", 5);
    await storage.initializeObservationalMemory({
      id: "om1",
      resourceId: "r1",
    } as never);
    await storage.updateActiveObservations({
      id: "om1",
      observations: "active",
      tokenCount: 5,
      lastObservedAt: new Date(0),
    });
    await storage.setObservingFlag("om1", true as never);
    await storage.clearObservationalMemory(null, "r1");
    expect(calls).toEqual([
      ["threadRead", { operation: "get", threadId: "t1" }],
      ["resourceRead", { operation: "get", projectId: "p1" }],
      ["omRead", { operation: "get", threadId: undefined, resourceId: "r1" }],
      [
        "omRead",
        {
          operation: "history",
          threadId: undefined,
          resourceId: "r1",
          limit: 5,
        },
      ],
      [
        "omWrite",
        { operation: "save", record: { id: "om1", resourceId: "r1" } },
      ],
      [
        "omWrite",
        {
          operation: "observe",
          projectId: "p1",
          id: "om1",
          observations: "active",
          tokenCount: 5,
          lastObservedAt: new Date(0).toISOString(),
          expectedActiveObservations: undefined,
          observedMessageIds: undefined,
          observedTimezone: undefined,
        },
      ],
      [
        "omWrite",
        { operation: "update", id: "om1", fields: { isObserving: true } },
      ],
      ["omWrite", { operation: "clear", threadId: null, resourceId: "r1" }],
    ]);
    expect(storage.supportsPartialThreadUpdate).toBe(true);
    expect(storage.supportsRunFencing()).toBe(false);
    await expect(storage.dangerouslyClearAll()).rejects.toThrow(
      /not implemented/,
    );
  });

  it("routes each of the 19 OM methods through the typed read/write commands", async () => {
    const { calls, storage } = mockedStorage();
    const record = { id: "om1", resourceId: "r1" };
    await storage.getObservationalMemory(null, "r1");
    await storage.getObservationalMemoryHistory(null, "r1", 10);
    const initial = await storage.initializeObservationalMemory({
      scope: "resource",
      threadId: null,
      resourceId: "r1",
      config: {},
    });
    const observation = {
      id: "om1",
      observations: "a",
      tokenCount: 1,
      lastObservedAt: new Date(0),
      expectedActiveObservations: "",
    };
    await storage.updateActiveObservations(observation);
    expect(await storage.commitActiveObservations(observation)).toEqual({
      applied: true,
    });
    await storage.updateBufferedObservations({
      id: "om1",
      bufferedObservations: "b",
    } as never);
    await storage.appendBufferedObservations({
      id: "om1",
      bufferedObservations: "b",
    } as never);
    await storage.swapBufferedToActive({
      id: "om1",
      activeObservations: "b",
    } as never);
    await storage.createReflectionGeneration({
      currentRecord: {
        ...initial,
        ...record,
        activeObservations: "a",
        observationTokenCount: 3,
      },
      reflection: "r",
      tokenCount: 1,
      newRecordId: "next",
    });
    await storage.updateBufferedReflection({
      id: "om1",
      bufferedReflection: "r",
    } as never);
    await storage.swapBufferedReflectionToActive({
      id: "om1",
      activeObservations: "r",
    } as never);
    await storage.setReflectingFlag("om1", true as never);
    await storage.setObservingFlag("om1", true as never);
    await storage.setBufferingObservationFlag("om1", true as never);
    await storage.setBufferingReflectionFlag("om1", true as never);
    await storage.insertObservationalMemoryRecord(record as never);
    await storage.clearObservationalMemory(null, "r1");
    await storage.setPendingMessageTokens("om1", 4 as never);
    await storage.updateObservationalMemoryConfig({
      id: "om1",
      config: { enabled: true },
    } as never);

    expect(calls).toHaveLength(19);
    expect(calls.filter(([name]) => name === "omRead")).toHaveLength(2);
    expect(calls.filter(([name]) => name === "omWrite")).toHaveLength(17);
    expect(calls).toContainEqual([
      "omWrite",
      {
        operation: "reflect",
        id: "om1",
        resourceId: "r1",
        threadId: undefined,
        snapshotObservations: "a",
        snapshotTokenCount: 3,
        reflection: "r",
        tokenCount: 1,
        newRecordId: "next",
      },
    ]);
    expect(
      calls.every(([name]) => name === "omRead" || name === "omWrite"),
    ).toBe(true);
  });

  it("provides an InMemory comparison frame for the same thread/message sequence", async () => {
    type WireThread = Record<string, unknown> & { id: string };
    type WireMessage = Record<string, unknown> & {
      id: string;
      threadId: string;
    };
    const threads = new Map<string, WireThread>();
    const messages = new Map<string, WireMessage>();
    const backend = {
      memoryThreadRead: vi.fn(async (payload: Record<string, unknown>) => {
        const request = payload as { operation: string; threadId?: string };
        return json(
          request.operation === "get"
            ? (threads.get(request.threadId ?? "") ?? null)
            : {
                threads: [...threads.values()],
                total: threads.size,
                page: 0,
                perPage: false,
                hasMore: false,
              },
        );
      }),
      memoryThreadWrite: vi.fn(async (payload: Record<string, unknown>) => {
        const request = payload as {
          operation: string;
          id?: string;
          thread?: WireThread;
        };
        const threadId = request.thread?.id ?? request.id ?? "";
        if (request.thread) threads.set(threadId, request.thread);
        else
          threads.set(threadId, {
            ...threads.get(threadId),
            ...request,
            id: threadId,
          });
        return json(threads.get(threadId));
      }),
      memoryThreadDelete: vi.fn(async (payload: { threadId: string }) => {
        threads.delete(payload.threadId);
        return json({ deleted: 1 });
      }),
      memoryMessageRead: vi.fn(async (payload: Record<string, unknown>) => {
        const request = payload as {
          operation: string;
          messageIds?: string[];
          threadId?: string | string[];
        };
        const rows = [...messages.values()];
        if (request.operation === "byId")
          return json({
            messages: (request.messageIds ?? []).flatMap((id) =>
              messages.has(id) ? [messages.get(id)] : [],
            ),
          });
        const threadIds = Array.isArray(request.threadId)
          ? request.threadId
          : [request.threadId];
        const found = rows.filter((message) =>
          threadIds.includes(message.threadId),
        );
        return json({
          messages: found,
          total: found.length,
          page: 0,
          perPage: false,
          hasMore: false,
        });
      }),
      memoryMessageWrite: vi.fn(async (payload: Record<string, unknown>) => {
        const request = payload as { messages: WireMessage[] };
        for (const message of request.messages)
          messages.set(message.id, { ...messages.get(message.id), ...message });
        return json({
          messages: request.messages.map((message) => messages.get(message.id)),
        });
      }),
      memoryMessageDelete: vi.fn(async (payload: { messageIds: string[] }) => {
        for (const id of payload.messageIds) messages.delete(id);
        return json({ deleted: payload.messageIds.length });
      }),
      memoryResourceRead: vi.fn(async () => json(null)),
      memoryResourceWrite: vi.fn(async () => json(null)),
    };
    const native = new NativeMemoryStorage(
      backend as unknown as NapiMemoryBackendLike,
      "p1",
      undefined,
      undefined,
      undefined,
      getSaveRun,
    );
    const memory = new InMemoryMemory({
      db: {
        threads: new Map(),
        messages: new Map(),
        resources: new Map(),
      } as never,
    });
    const thread = {
      id: "t1",
      resourceId: "r1",
      title: "title",
      createdAt: new Date("2026-11-27T00:00:00.000Z"),
      updatedAt: new Date("2026-11-27T00:00:00.000Z"),
      metadata: {},
    };
    const message = {
      id: "m1",
      threadId: "t1",
      resourceId: "r1",
      role: "user" as const,
      createdAt: new Date("2026-11-27T00:00:00.000Z"),
      content: { text: "hello" } as never,
    };

    await Promise.all([
      native.saveThread({ thread }),
      memory.saveThread({ thread }),
    ]);
    await Promise.all([
      native.saveMessages({ messages: [message] }),
      memory.saveMessages({ messages: [message] }),
    ]);
    const listed = await Promise.all([
      native.listMessages({ threadId: "t1" }),
      memory.listMessages({ threadId: "t1" }),
    ]);
    expect(
      listed.map(({ messages: rows }) => rows.map(({ id }) => id)),
    ).toEqual([["m1"], ["m1"]]);
    const byId = await Promise.all([
      native.listMessagesById({ messageIds: ["m1"] }),
      memory.listMessagesById({ messageIds: ["m1"] }),
    ]);
    expect(byId.map(({ messages: rows }) => rows.map(({ id }) => id))).toEqual([
      ["m1"],
      ["m1"],
    ]);
    await Promise.all([
      native.deleteMessages(["m1"]),
      memory.deleteMessages(["m1"]),
    ]);
    const afterDelete = await Promise.all([
      native.listMessages({ threadId: "t1" }),
      memory.listMessages({ threadId: "t1" }),
    ]);
    expect(afterDelete.map(({ messages: rows }) => rows.length)).toEqual([
      0, 0,
    ]);
    await Promise.all([
      native.deleteThread({ threadId: "t1" }),
      memory.deleteThread({ threadId: "t1" }),
    ]);
    expect(
      await Promise.all([
        native.getThreadById({ threadId: "t1" }),
        memory.getThreadById({ threadId: "t1" }),
      ]),
    ).toEqual([null, null]);
  });

  it("compares empty OM reads against InMemoryMemory", async () => {
    const om = new Map<string, Record<string, unknown>>();
    const backend = {
      memoryThreadRead: vi.fn(async () => json(null)),
      memoryThreadWrite: vi.fn(async () => json(null)),
      memoryThreadDelete: vi.fn(async () => json(null)),
      memoryMessageRead: vi.fn(async () =>
        json({
          messages: [],
          total: 0,
          page: 0,
          perPage: false,
          hasMore: false,
        }),
      ),
      memoryMessageWrite: vi.fn(async () => json({ messages: [] })),
      memoryMessageDelete: vi.fn(async () => json({ deleted: 0 })),
      memoryResourceRead: vi.fn(async () => json(null)),
      memoryResourceWrite: vi.fn(async () => json(null)),
      memoryObservationalMemoryRead: vi.fn(
        async (payload: { operation: string; resourceId: string }) => {
          const records = [...om.values()].filter(
            (record) => record.resourceId === payload.resourceId,
          );
          return json(
            payload.operation === "history" ? records : (records[0] ?? null),
          );
        },
      ),
      memoryObservationalMemoryWrite: vi.fn(
        async (payload: Record<string, unknown>) => {
          if (payload.operation === "save") {
            const record = payload.record as Record<string, unknown>;
            om.set(String(record.id), record);
            return json(record);
          }
          if (payload.operation === "update") {
            const current = om.get(String(payload.id))!;
            const record = { ...current, ...(payload.fields as object) };
            om.set(String(payload.id), record);
            return json(record);
          }
          om.clear();
          return json(null);
        },
      ),
    };
    const native = new NativeMemoryStorage(
      backend as unknown as NapiMemoryBackendLike,
      "p1",
      undefined,
      undefined,
      undefined,
      getSaveRun,
    );
    const memory = new InMemoryMemory({
      db: {
        threads: new Map(),
        messages: new Map(),
        resources: new Map(),
        observationalMemory: new Map(),
      } as never,
    });
    const current = await Promise.all([
      native.getObservationalMemory(null, "r1"),
      memory.getObservationalMemory(null, "r1"),
    ]);
    expect(current).toEqual([null, null]);
    const history = await Promise.all([
      native.getObservationalMemoryHistory(null, "r1", 10),
      memory.getObservationalMemoryHistory(null, "r1", 10),
    ]);
    expect(history).toEqual([[], []]);
  });
});
