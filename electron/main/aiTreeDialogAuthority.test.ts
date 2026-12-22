import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { NAPI_COMMANDS, SHELL_COMMAND_NAMES } from "../shared/ipcContract.js";
import { AGENT_TOOL_COMMANDS, bindRendererAuthorityForIpc } from "./ipc.js";
import { d2aRouteLedgersForTest } from "./profileEgress.js";

vi.mock("electron", () => ({}));
vi.mock("./shellCommands.js", () => ({}));
vi.mock("./windows.js", () => ({}));

it("keeps a non-empty route for the first AI tree dialog apply without an agent capability", () => {
  const requestId = "dialog-request";
  const traceId = "dialog-trace";
  const scene = { tempId: "tmp:scene", nodeType: "scene", title: "Opening" };
  const payload = {
    requestId,
    projectId: "p1",
    sessionId: "t-session",
    surface: "in-app-agent",
    kind: "scaffold",
    updatedAt: "2026-10-25T00:00:00.000Z",
    model: "test-model",
    traceId,
    creates: [
      {
        ...scene,
        id: "dialog-scene",
        parentId: null,
        sortOrder: "a0",
        synopsis: null,
      },
    ],
    updates: [],
    ops: [{ op: "create", ...scene, parentRef: null }],
    redo: false,
    originalTransactionId: null,
    undoJournalId: null,
    eventUid: requestId,
    authorityRoute: "interactive-agent-command",
    caller: "chat-tool-executor",
    controls: [
      "knowledge-write-policy",
      "stable-request-id",
      "agent-provenance",
      "field-authority",
      "typed-writer",
      "occ",
      "undo-journal",
      "change-event",
      "change-feed",
    ],
    provenance: { requestId, traceId },
    writesAuthorityProtectedField: false,
  };

  const bind = (cmd: string, overrides = {}) =>
    bindRendererAuthorityForIpc(
      cmd,
      { payload: { ...payload, ...overrides } },
      7,
    ).payload;
  const bound = bind("ai_tree_dialog_apply");
  expect(bound).toMatchObject({ ...payload, origin: "ai-apply" });
  expect(
    bind("ai_tree_dialog_apply", {
      origin: "human",
      authorityRoute: "human-direct",
      caller: "human-ui",
      surface: "forged",
      controls: [],
      agentAuthorityCapability: "not-a-grant",
      executionId: "forged",
      mainOwnedProvenanceId: "forged",
    }),
  ).toEqual(bound);
  expect(bind("ai_tree_plan_apply", { origin: "ai-apply" })).toMatchObject({
    authorityRoute: "",
  });
});

it("ai_tree_* は全て Main で authority を必須にし、内部処理として分類する", () => {
  const commands = [
    ...Object.keys(NAPI_COMMANDS),
    ...SHELL_COMMAND_NAMES,
  ].filter((name) => name.startsWith("ai_tree_"));
  expect(commands).toContain("ai_tree_dialog_apply");
  const { internal } = d2aRouteLedgersForTest();
  for (const cmd of commands) {
    // commandRequiresRendererAuthority が漏れると不正な payload が素通りする。
    expect(
      bindRendererAuthorityForIpc(cmd, { payload: null }, 7),
      cmd,
    ).not.toHaveProperty("payload");
    expect(internal).toContain(cmd);
  }
  expect(
    Object.values(AGENT_TOOL_COMMANDS).map((tool) => tool.command),
  ).not.toContain("ai_tree_dialog_apply");
});

it("agent の呼び手はダイアログの入口を選べない", () => {
  for (const path of ["chat/agent/toolExecutors.ts", "agent-writes/tree.ts"]) {
    const code = readFileSync(
      new URL(`../../src/features/${path}`, import.meta.url),
      "utf8",
    );
    expect(code).not.toMatch(
      /ai_tree_dialog_apply|applyAiTreeDialogPlan|runAiTreeGeneration/,
    );
  }
});
