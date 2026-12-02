import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "@/../electron/shared/agentRunLifecycleWire";
import { notifyAgentRun } from "./agentRunNotifyApi";
import { invoke } from "./tauri";

vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("./tauri", () => ({ invoke: vi.fn() }));

const request: AgentRunNotifyRequest = {
  event: "closed",
  operationId: "operation",
  projectId: "project",
  expectedWorkspacePath: "/workspace",
  word: "provider_error",
};

afterEach(() => vi.resetAllMocks());

describe("notifyAgentRun", () => {
  it.each<AgentRunNotifyResponse["status"]>([
    "recorded",
    "not_recording",
    "unrecorded",
    "interrupted",
    "invalid",
    "refused",
  ])("accepts the wire status %s", async (status) => {
    vi.mocked(invoke).mockResolvedValue({ status });
    await expect(notifyAgentRun(request)).resolves.toBe(status);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      AGENT_RUN_NOTIFY_COMMAND,
      request,
    );
  });

  it.each([
    [null],
    [[]],
    ["recorded"],
    [{}],
    [{ status: "error" }],
    [{ status: "unknown" }],
    [{ status: 1 }],
  ])("maps an invalid response to error (%j)", async (response) => {
    vi.mocked(invoke).mockResolvedValue(response);
    await expect(notifyAgentRun(request)).resolves.toBe("error");
  });

  it("absorbs synchronous IPC exceptions", async () => {
    vi.mocked(invoke).mockImplementation(() => {
      throw new Error("transport exception");
    });
    await expect(notifyAgentRun(request)).resolves.toBe("error");
  });

  it.each(["IPC_TIMEOUT", "WORKSPACE_SWITCHING"])(
    "absorbs IPC rejections (%s)",
    async (code) => {
      vi.mocked(invoke).mockRejectedValue(Object.assign(new Error(), { code }));
      await expect(notifyAgentRun(request)).resolves.toBe("error");
    },
  );
});
