import { expect, it, vi } from "vitest";
import {
  emptyIdCases,
  nullInputCases,
} from "../shared/agentWriteNullInput.testSupport.js";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";
import type { MastraAgentWriteToolName } from "../shared/mastraAgentTurnWire.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import {
  agentEventCreateInput,
  fixture,
  records,
} from "./mastraTurnOwner.stopWrite.testSupport.js";

const foreshadow = { title: "A" };
const event = agentEventCreateInput;

it.each([
  [
    "create_foreshadow",
    { ...foreshadow, loadBearing: "heavy" },
    foreshadow,
    "loadBearing must be one of critical|supporting|optional, got 'heavy'",
  ],
  [
    "create_event",
    { ...event, kind: "party" },
    event,
    "kind must be one of: generic, birth, death",
  ],
  [
    "create_event",
    { ...event, primaryCodexId: " " },
    event,
    "primaryCodexId must not be empty",
  ],
] as const)(
  "%s の引数 %j を許可と Native の前に断り、直した引数は通る",
  async (name, bad, good, text) => {
    const h = fixture([
      { id: "bad", name, input: bad },
      { id: "good", name, input: good },
    ]);
    const original = h.backend.sendAgentMessage!;
    const send = vi.fn(async (...args: Parameters<typeof original>) => {
      // 断った後の送信までに、許可の照合も書込みも始まっていない。
      if (send.mock.calls.length === 2) {
        expect(h.bindWriteCapability).not.toHaveBeenCalled();
        expect(h.writer).not.toHaveBeenCalled();
      }
      return original(...args);
    });
    h.backend.sendAgentMessage = send;
    const result = await h.run();
    expect(result.stoppedReason).toBe("completed");
    expect(send.mock.calls[1]![0]).toMatchObject({
      messages: expect.arrayContaining([
        {
          role: "tool_result",
          toolUseId: "bad",
          isError: true,
          content: `Error: ${text}`,
        },
      ]),
    });
    expect(h.bindWriteCapability).toHaveBeenCalledOnce();
    expect(h.writer).toHaveBeenCalledOnce();
    expect(result.toolCallRecords).toMatchObject([
      { params: bad, resultSummary: text },
      { params: good, undoId: records[0]!.undoId },
    ]);
  },
);

it("題と並びの前後の空白を除いた値で、許可の照合を通して書き込む", async () => {
  const h = fixture([
    {
      id: "padded",
      name: "create_event",
      input: { ...event, title: " A ", sceneIds: [" s ", ""] },
    },
  ]);
  const result = await h.run();
  expect(result.toolCallRecords).toMatchObject([
    { undoId: records[0]!.undoId },
  ]);
  expect(h.writer).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ title: "A", sceneIds: ["s"] }),
  );
});

it.each([
  [
    "create_codex_entry",
    { type: "person", name: " " },
    "type and name are required",
  ],
  ["update_codex_entry", { id: "c", name: "" }, "name must not be empty"],
  ["create_snippet", { title: "A", sceneId: "" }, "sceneId must not be empty"],
  [
    "update_foreshadow",
    { id: "h", baseVersion: 1, title: " " },
    "title must not be empty",
  ],
  ["update_event", { eventId: "e", title: "" }, "title must not be empty"],
] as const)(
  "%s の引数 %j を送り続けても、断った回を数えて上限で終わる",
  async (name, input, text) => {
    const h = fixture(
      Array.from({ length: 12 }, (_, i) => ({ id: `bad-${i}`, name, input })),
    );
    const result = await h.run();
    expect(result.stoppedReason).toBe("limit_calls");
    expect(result.toolCallRecords).toHaveLength(10);
    expect(
      result.toolCallRecords.every(
        ({ resultSummary }) => resultSummary === text,
      ),
    ).toBe(true);
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  },
);

it("null の表は、引数を検査する道具の省ける欄を全部含む", () => {
  const tools = new Set([
    "create_codex_entry",
    "update_codex_entry",
    "create_foreshadow",
    "update_foreshadow",
    "create_snippet",
    "create_event",
    "update_event",
  ]);
  const optional = createMastraWriteToolDefinitions()
    .filter(({ name }) => tools.has(name))
    .flatMap(({ name, inputSchema }) => {
      const { properties, required = [] } = inputSchema as {
        properties: object;
        required?: string[];
      };
      return Object.keys(properties)
        .filter((field) => !required.includes(field))
        .map((field) => `${name}.${field}`);
    });
  expect(
    [
      ...new Set(nullInputCases.map(({ tool, field }) => `${tool}.${field}`)),
    ].sort(),
  ).toEqual(optional.sort());
});

it.each([...nullInputCases, ...emptyIdCases])(
  "$tool の $field の null・空文字の扱い（$input）",
  async ({ tool, input, mastra }) => {
    const h = fixture(
      [{ id: "null", name: tool as MastraAgentWriteToolName, input }],
      "",
      {
        loadReadBindings: async () =>
          ({
            canResolveCodexEntries: async () => true,
            canResolveForeshadow: async () => true,
          }) as never,
        sendQuestion: (_, question) => {
          queueMicrotask(
            () => void h.owner.answer(h.context, screenAnswer(question)),
          );
          return true;
        },
      },
    );
    const { dbExecute } = h.backend;
    Object.assign(h.backend, {
      agentCodexCreate: h.writer,
      agentCodexUpdate: h.writer,
      agentEventUpdate: h.writer,
      agentForeshadowUpdate: h.writer,
      agentSnippetCreate: h.writer,
      eventGetVersion: async () => "1",
      dbExecute: async (...args: Parameters<typeof dbExecute>) =>
        args[0].startsWith("SELECT version FROM codex_entries")
          ? JSON.stringify({ rows: [{ version: 1 }] })
          : dbExecute(...args),
    });
    const { toolCallRecords } = await h.run();
    expect(h.writer).toHaveBeenCalledTimes(mastra === null ? 1 : 0);
    expect(toolCallRecords).toMatchObject([
      mastra === null
        ? { undoId: records[0]!.undoId }
        : { resultSummary: mastra },
    ]);
  },
);
