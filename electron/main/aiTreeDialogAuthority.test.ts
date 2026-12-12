import { expect, it, vi } from "vitest";

import { bindRendererAuthorityForIpc } from "./ipc.js";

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
    origin: "ai-apply",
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

  const bound = bindRendererAuthorityForIpc(
    "ai_tree_plan_apply",
    { payload },
    7,
  );
  const { authorityRoute } = bound.payload as { authorityRoute: string };
  const message = `authorityRoute = ${JSON.stringify(authorityRoute)}`;
  expect(authorityRoute, message).toBeTypeOf("string");
  expect(authorityRoute, message).not.toBe("");
});
