import { describe, expect, it } from "vitest";

import { mapCodexNotification } from "./eventMapper.js";

const context = {
  projectId: "project-1",
  sessionId: "session-1",
  grimodexTurnId: "grimodex-turn-1",
};

describe("mapCodexNotification", () => {
  it("maps an authoritative failed completion to a terminal turn error", () => {
    expect(
      mapCodexNotification(
        "turn/completed",
        {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: { message: "model execution failed", code: "turn_failed" },
            items: [],
          },
        },
        context,
      ),
    ).toEqual({
      ...context,
      codexTurnId: "turn-1",
      event: {
        type: "turn-error",
        message: "model execution failed",
        code: "turn_failed",
        retryable: false,
      },
    });
  });

  it.each([
    { turn: { status: "failed" } },
    { status: "failed" },
    { status: { status: "failed" }, turn: { status: "completed" } },
  ])("同じ完了通知の failed を正常理由より優先する: %j", (failure) => {
    expect(
      mapCodexNotification(
        "turn/completed",
        { ...failure, stopReason: "end_turn" },
        context,
      ),
    ).toMatchObject({ event: { type: "turn-error", retryable: false } });
  });

  it.each([
    [{ status: "eos" }, "eos"],
    [{ status: "interrupted" }, "interrupted"],
    [
      { turn: { status: "interrupted" }, stopReason: "end_turn" },
      "interrupted",
    ],
    [{ turn: { status: "completed" }, stopReason: "eos" }, "eos"],
    [{ turn: { status: "completed" }, stopReason: "" }, "completed"],
  ] as const)("完了通知 %j の終了理由は %s", (params, stopReason) => {
    expect(
      mapCodexNotification("turn/completed", params, context),
    ).toMatchObject({
      event: { type: "turn-completed", stopReason },
    });
  });

  it("keeps a successful completion as a completion event", () => {
    expect(
      mapCodexNotification(
        "turn/completed",
        {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", items: [] },
        },
        context,
      ),
    ).toMatchObject({
      codexTurnId: "turn-1",
      event: { type: "turn-completed", stopReason: "completed" },
    });
  });
});
