import { describe, expect, it } from "vitest";
import { bindRendererAuthorityForIpc } from "./ipc.js";

const operations = [{ kind: "eventClearDate", eventId: "evt-1" }];

describe("chronicle bulk mutation authority binding", () => {
  it("routes a manual panel payload to human-direct only when origin is human", () => {
    const manual = {
      requestId: "req-1",
      projectId: "proj-1",
      sessionId: "sess-1",
      surface: "manual",
      origin: "human",
      operations,
    };
    const bound = bindRendererAuthorityForIpc(
      "chronicle_bulk_mutate",
      { payload: manual },
      1,
    ) as { payload: Record<string, unknown> };
    expect(bound.payload.authorityRoute).toBe("human-direct");
    expect(bound.payload.eventUid).toBe("req-1");
  });

  it("rejects a payload without origin (the pre-fix manual shape)", () => {
    const withoutOrigin = {
      requestId: "req-2",
      projectId: "proj-1",
      sessionId: "sess-1",
      surface: "manual",
      operations,
    };
    const bound = bindRendererAuthorityForIpc(
      "chronicle_bulk_mutate",
      { payload: withoutOrigin },
      1,
    ) as { payload: Record<string, unknown> };
    expect(bound.payload.authorityRoute).toBe("");
  });
});
