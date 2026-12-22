import { describe, expect, it, vi } from "vitest";
import { readAgentRunInteractionStates } from "./agentRunInteractions.js";

const key = { projectId: "project", chatSessionId: "chat", runId: "run" };
const pending = {
  interactionId: "interaction",
  toolCallId: "tool",
  kind: "approval",
  status: "pending",
  resolution: null,
  version: 0,
};

function read(raw: string) {
  return readAgentRunInteractionStates(
    { agentRunReadInteractions: vi.fn().mockResolvedValue(raw) },
    key,
  );
}

describe("readAgentRunInteractionStates", () => {
  it("Native へはスコープの ID だけを渡し、行が無い道具は none を返す", async () => {
    const agentRunReadInteractions = vi.fn().mockResolvedValue("[]");
    const lookup = await readAgentRunInteractionStates(
      { agentRunReadInteractions },
      { ...key, extra: true } as typeof key,
    );
    expect(agentRunReadInteractions).toHaveBeenCalledWith(key);
    expect(lookup("tool")).toBe("none");
  });

  it.each([
    ["pending", null, "pending"],
    ["resolved", "approved", "approved"],
    ["resolved", "rejected", "rejected"],
    ["superseded", null, "superseded"],
    ["expired", null, "expired"],
    ["cancelled", null, "cancelled"],
  ])("承認の %s / %s を %s に写す", async (status, resolution, state) => {
    const lookup = await read(
      JSON.stringify([{ ...pending, status, resolution }]),
    );
    expect(lookup("tool")).toBe(state);
    expect(lookup("other-tool")).toBe("none");
  });

  it.each(["approval", "user_question"])(
    "同じ道具に %s が重なると、順序にかかわらず cancelled を返す",
    async (kind) => {
      const second = { ...pending, interactionId: "second", kind };
      const other = { ...pending, interactionId: "other", toolCallId: "other" };
      for (const rows of [
        [pending, second, other],
        [second, pending, other],
      ]) {
        const lookup = await read(JSON.stringify(rows));
        expect(lookup("tool")).toBe("cancelled");
        expect(lookup("other")).toBe("pending");
      }
    },
  );

  it("承認以外の行だけがある道具も cancelled に写す", async () => {
    const lookup = await read(
      JSON.stringify([
        { ...pending, kind: "user_question", status: "resolved" },
      ]),
    );
    expect(lookup("tool")).toBe("cancelled");
  });

  it.each([
    ["未知のキー", { request: "body" }],
    ["解決値の欠落", { resolution: undefined }],
    ["Interaction ID の型違い", { interactionId: 1 }],
    ["道具 ID の型違い", { toolCallId: false }],
    ["種別の型違い", { kind: null }],
    ["状態の型違い", { status: 1 }],
    ["未知の状態", { status: "unknown" }],
    ["解決値の型違い", { status: "resolved", resolution: true }],
    ["未知の解決値", { status: "resolved", resolution: "accepted" }],
    ["解決済みで解決値が null", { status: "resolved" }],
    ["未解決で解決値がある", { resolution: "approved" }],
    [
      "承認以外の解決値",
      { kind: "user_question", status: "resolved", resolution: "body" },
    ],
    ["版の型違い", { version: "0" }],
    ["負の版", { version: -1 }],
    ["安全な整数の範囲外の版", { version: Number.MAX_SAFE_INTEGER + 1 }],
  ])("%s を拒否する", async (_label, override) => {
    await expect(
      read(JSON.stringify([{ ...pending, ...override }])),
    ).rejects.toThrow("AGENT_RUN_INTERACTIONS_INVALID");
  });

  it.each(["{", "{}", "null", "[null]"])(
    "不正な結果 %s を拒否する",
    async (raw) => {
      await expect(read(raw)).rejects.toThrow();
    },
  );

  it("Native の口が無い場合と run が無い場合を読み取りエラーとして扱う", async () => {
    await expect(readAgentRunInteractionStates({}, key)).rejects.toThrow(
      "AGENT_RUN_INTERACTIONS_INVALID",
    );
    await expect(
      readAgentRunInteractionStates(
        {
          agentRunReadInteractions: vi
            .fn()
            .mockRejectedValue(new Error("AGENT_RUN_NOT_FOUND")),
        },
        key,
      ),
    ).rejects.toThrow("AGENT_RUN_NOT_FOUND");
  });
});
