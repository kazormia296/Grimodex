import i18next from "i18next";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { chatTurnMastraEngine } from "@/application/chat/chatTurnMastraEngine";
import * as quiescence from "@/application/lifecycle/quiescenceLease";
import { sendAgentMessage } from "@/features/chat/chatApi";
import * as semantic from "@/features/semantic-search/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { debugLog, useDebugLogStore } from "@/lib/debugLog";
import * as tauri from "@/lib/tauri";
import ja from "@/locales/ja.json";
import en from "@/locales/en.json";
import { formatAgentLoopToolResult } from "./agentLoopResume";
import * as help from "./appHelpTools";
import { denseEventHitsOrEmpty } from "./chronicleSearchPort";
import { LEGACY_CODEX_READ_CONTEXT } from "./codexReadContext";
import { getResearchSubagentTools } from "./toolDefinitions";
import {
  executeReadOnlyTool,
  executeTool,
  READ_ONLY_EXECUTORS,
} from "./toolExecutors";

const gate = vi.hoisted(() => ({ notify: false }));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return gate.notify;
  },
}));
const failed =
  "read_failed: The read did not complete. Retry at most once; if it fails again, tell the user.";
const timeout =
  "read_timeout: The read did not answer in time. Retry at most once; if it fails again, tell the user.";
const invalid =
  "read_invalid: The read returned an unexpected result. Retry at most once; if it fails again, tell the user.";
const markers = ["MARK_ID_7731", "MARK_NAME_7731"];
const text = markers.join(" ");
const summary = () => `Error: ${i18next.t("common.error")}`;
const names = getResearchSubagentTools().map(({ name }) => name);
const params = {
  id: "id",
  sceneId: "s",
  threadId: "t",
  query: "test",
  tags: ["tag"],
  eventId: "e",
  codexId: "c",
};

beforeAll(async () => {
  await i18next.init({
    lng: "ja",
    resources: { ja: { translation: ja }, en: { translation: en } },
  });
  expect(names).toHaveLength(24);
  expect(new Set(names)).toEqual(new Set(Object.keys(READ_ONLY_EXECUTORS)));
});
afterEach(() => {
  vi.restoreAllMocks();
  gate.notify = false;
});

function failRead(error: unknown) {
  vi.spyOn(useTreeStore, "getState").mockImplementation(() => {
    throw error;
  });
  vi.spyOn(help, "getAppHelpIndexTool").mockRejectedValue(error);
  vi.spyOn(help, "getAppHelpTool").mockRejectedValue(error);
  vi.spyOn(help, "getUiStateTool").mockRejectedValue(error);
}

it.each(names)(
  "%s の読みの失敗は両方の dispatch で同じ返答と記録になる",
  async (name) => {
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    failRead(new Error(text));
    for (const notify of [false, true]) {
      gate.notify = notify;
      for (const dispatch of [executeTool, executeReadOnlyTool]) {
        log.mockClear();
        const result = await dispatch(name, "call", params);
        expect(result).toEqual({
          name,
          toolCallId: "call",
          content: null,
          tokensUsed: 0,
          error: failed,
          summary: summary(),
        });
        for (const marker of markers) {
          expect(JSON.stringify(result)).not.toContain(marker);
          expect(result.summary).not.toContain(marker);
        }
        expect(log.mock.calls).toEqual([
          [
            "ChatAgent",
            `read_failed tool=${name} kind=Error`,
            {
              sensitivity: "safe",
              fields: { tool: name, code: "read_failed", kind: "Error" },
            },
          ],
        ]);
      }
    }
  },
);

it.each([null, text, Object.create(null), new TypeError(text)])(
  "例外の種類を限定する（%#）",
  async (error) => {
    failRead(error);
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    expect(await executeReadOnlyTool("get_scene", "c", params)).toMatchObject({
      error: failed,
      summary: summary(),
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![1]).toBe(
      `read_failed tool=get_scene kind=${error instanceof TypeError ? "TypeError" : "unknown"}`,
    );
  },
);

it("記録が投げても返答は変わらない", async () => {
  failRead(new Error(text));
  const log = vi.spyOn(debugLog, "error").mockImplementation(() => {
    throw new Error("log");
  });
  expect(await executeTool("get_scene", "c", params)).toMatchObject({
    error: failed,
    summary: summary(),
  });
  expect(log).toHaveBeenCalledTimes(1);
});

it.each([
  ["IPC_TIMEOUT", timeout, "read_timeout", "Error"],
  ["UNKNOWN", failed, "read_failed", "Error"],
  ["TypeError", failed, "read_failed", "TypeError"],
] as const)(
  "db_execute の %s を Drizzle 経由で分類する",
  async (code, message, expected, kind) => {
    const error =
      code === "TypeError"
        ? new TypeError(text)
        : new tauri.IpcInvokeError("db_execute", {
            code,
            message: text,
            retryable: false,
            outcome: "failed",
          });
    const invoke = vi
      .spyOn(tauri, "invoke")
      .mockImplementation(async (command) => {
        if (command === "db_execute") throw error;
        throw new Error("unexpected command");
      });
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    const result = await executeTool("get_codex_entry", "c", params);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["db_execute"]);
    expect(result.error).toBe(message);
    expect(result.summary).toBe(summary());
    expect(log.mock.calls.map((call) => call[1])).toEqual([
      `${expected} tool=get_codex_entry kind=${kind}`,
    ]);
  },
);

it("引数の案内はそのまま返し、記録しない", async () => {
  const log = vi.spyOn(debugLog, "error");
  for (const notify of [false, true]) {
    gate.notify = notify;
    for (const dispatch of [executeTool, executeReadOnlyTool]) {
      const result = await dispatch("list_open_foreshadows", "c", {
        includeSettled: "true",
      });
      expect(result.error).toBe("includeSettled must be a boolean");
      expect(result.summary).toBe(`Error: ${result.error}`);
    }
  }
  expect(log).not.toHaveBeenCalled();
});

it.each([
  ["ja", "エラーが発生しました"],
  ["en", "An error occurred"],
])("%s の画面では両経路とも固定文だけを翻訳する", async (lng, translation) => {
  await i18next.changeLanguage(lng);
  failRead(new Error(text));
  vi.spyOn(debugLog, "error").mockImplementation(() => {});
  const ui = `Error: ${translation}`;
  expect.soft((await executeTool("get_scene", "c", params)).summary).toBe(ui);
  const other = [
    "Unknown help id",
    ` ${failed}`,
    `${timeout}!`,
    "MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT: outcome is uncertain; do not repeat the operation",
  ];
  const result = chatTurnMastraEngine.toAgentLoopResult(
    {},
    {
      finalText: "",
      finalThinkingBlocks: [],
      citations: [],
      stoppedReason: "completed",
      usage: { tokensIn: null, tokensOut: null, totalTokens: 0, cost: null },
      toolCallRecords: [failed, timeout, invalid, ...other].map(
        (resultSummary) => ({
          name: "get_scene",
          params: {},
          tokensUsed: 0,
          resultSummary,
        }),
      ),
    },
  );
  expect(result.toolCallRecords.map((r) => r.resultSummary)).toEqual([
    ui,
    ui,
    ui,
    ...other,
  ]);
});

it("読みの失敗は、例外の文の中身を返答・画面・console・ログに出さない", async () => {
  const spies = (["debug", "info", "log", "warn", "error"] as const).map(
    (method) => vi.spyOn(console, method).mockImplementation(() => {}),
  );
  useDebugLogStore.getState().clear();
  const query = "query-7731";
  const body = "body-7731";
  const path = "/example/path-7731";
  const error = new Error(`${text} ${body} ${path}`);
  failRead(error);
  vi.spyOn(semantic, "eventsSemanticSearch").mockRejectedValue(error);
  vi.spyOn(semantic, "codexSemanticSearch").mockRejectedValue(error);
  const result = await executeTool("get_scene", "c", params);
  const args = { projectId: "p", query, limit: 3 };
  expect(await denseEventHitsOrEmpty(args)).toEqual([]);
  expect(await LEGACY_CODEX_READ_CONTEXT.native.codexSemantic(args)).toEqual(
    [],
  );
  const entries = useDebugLogStore.getState().entries;
  const calls = spies.flatMap((spy) => spy.mock.calls);
  for (const [place, value] of Object.entries({
    reply: [result.content, result.error, result],
    screen: result.summary,
    console: calls,
    log: entries,
  })) {
    const serialized = JSON.stringify(value, (_, v) =>
      v instanceof Error ? v.message : v,
    );
    for (const marker of [...markers, query, body, path])
      expect.soft(serialized, place).not.toContain(marker);
  }
  expect(entries.map((entry) => entry.message)).toEqual([
    "read_failed tool=get_scene kind=Error",
    "read_failed tool=search_events kind=Error",
    "read_failed tool=search_codex kind=Error",
  ]);
});

it("次の送信と監査の request.prepared は読みの固定文を使う", async () => {
  vi.spyOn(debugLog, "error").mockImplementation(() => {});
  vi.spyOn(help, "getUiStateTool").mockRejectedValue(new Error(text));
  const result = await executeTool("get_ui_state", "call", {});
  const { toolUseId, content, isError } = formatAgentLoopToolResult(
    result,
    4000,
    (s) => s.length,
  );
  const state = useWorkspaceStore.getState();
  vi.spyOn(useWorkspaceStore, "getState").mockReturnValue({
    ...state,
    activeWorkspacePath: "/workspace",
    workspaceSwitchInProgress: false,
  });
  const invoke = vi
    .spyOn(tauri, "invoke")
    .mockImplementation(async (command) =>
      command === "send_agent_message"
        ? { blocks: [], stopReason: "end_turn" }
        : { insertedCount: 1 },
    );
  await sendAgentMessage(
    [{ role: "tool_result", toolUseId, content, isError }],
    [],
    { pathId: "chat_agent_main", projectId: "project" },
  );
  const sent = invoke.mock.calls.find(
    ([cmd]) => cmd === "send_agent_message",
  )?.[1]?.messages;
  const events = invoke.mock.calls
    .filter(([cmd]) => cmd === "ai_audit_append_batch")
    .flatMap(([, args]) => args?.events as { eventType: string }[]);
  const prepared = events.find((e) => e.eventType === "request.prepared");
  for (const record of [sent, prepared])
    expect(JSON.stringify(record)).toContain(`Error: ${failed}`);
  for (const marker of markers)
    expect(JSON.stringify([sent, events])).not.toContain(marker);
});

const cancelledRead = () =>
  new tauri.IpcInvokeError("db_execute", {
    code: "IPC_READ_CANCELLED",
    message: text,
    retryable: true,
    outcome: "failed",
  });

it("作品の切替えの静止で実物の読みが締切られたら、返答は固定文のまま記録は 0 行", async () => {
  // 実物の lease と読みの締切りで取消しを作る（spy は使わない）。
  const lease = quiescence.acquireQuiescenceLease("project-load", {
    transition: {
      kind: "project",
      from: {
        workspacePath: "/novel",
        workspaceOpenRevision: 5,
        projectId: "project-a",
      },
      to: {
        workspacePath: "/novel",
        workspaceOpenRevision: 5,
        projectId: "project-b",
      },
    },
  });
  try {
    const cancelled = await tauri
      .invoke("get_global_settings")
      .catch((error: unknown) => error);
    expect(cancelled).toMatchObject({ code: "IPC_READ_CANCELLED" });
    failRead(cancelled);
    const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
    for (const dispatch of [executeTool, executeReadOnlyTool]) {
      expect(await dispatch("get_scene", "c", params)).toMatchObject({
        error: failed,
        summary: summary(),
      });
    }
    expect(log).not.toHaveBeenCalled();
  } finally {
    lease.release();
  }
});

it("静止でなければ、取消しの code の読みも記録は 1 行になる", async () => {
  failRead(cancelledRead());
  vi.spyOn(quiescence, "isWorkReplacingQuiescenceActive").mockReturnValue(
    false,
  );
  const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
  expect(await executeTool("get_scene", "c", params)).toMatchObject({
    error: failed,
    summary: summary(),
  });
  expect(log.mock.calls.map((call) => call[1])).toEqual([
    "read_failed tool=get_scene kind=Error",
  ]);
});

it("get_codex_entry の id が文字列にできない時も、固定文の返答と記録 1 行で続く", async () => {
  const log = vi.spyOn(debugLog, "error").mockImplementation(() => {});
  const result = await executeTool("get_codex_entry", "c", {
    id: { toString: 1 },
  });
  expect(result).toMatchObject({ error: failed, summary: summary() });
  expect(log.mock.calls.map((call) => call[1])).toEqual([
    "read_failed tool=get_codex_entry kind=TypeError",
  ]);
});
