import { afterEach, expect, it, vi } from "vitest";
import {
  invokeAgentRunInterruptedContent,
  invokeAgentRunInterruptedStatus,
  invokeAgentRunCloseAfterPreserve,
  invokeAgentRunResume,
} from "./agentRunResumeApi";

const mocks = vi.hoisted(() => ({
  enabled: false,
  invoke: vi.fn(),
  loadTauri: vi.fn(),
}));
vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  get AGENT_RUN_NOTIFY_ENABLED() {
    return mocks.enabled;
  },
}));
vi.mock("./tauri", () => {
  mocks.loadTauri();
  return { invoke: mocks.invoke };
});

const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
};
const target = { ...scope, runId: "run", expectedVersion: 0 };
const operation = { ...target, operationId: "operation" };
const resume = { ...operation, requestId: "request" };
const calls = [
  [
    "agent_run_interrupted_status",
    scope,
    () => invokeAgentRunInterruptedStatus(scope),
  ],
  [
    "agent_run_interrupted_content",
    target,
    () => invokeAgentRunInterruptedContent(target),
  ],
  [
    "agent_run_close_after_preserve",
    operation,
    () => invokeAgentRunCloseAfterPreserve(operation),
  ],
  ["agent_run_resume", resume, () => invokeAgentRunResume(resume)],
] as const;

afterEach(() => {
  mocks.enabled = false;
  vi.resetAllMocks();
});

it("旗が閉じていれば IPC モジュールを読まず全呼び出しが not_recording を返す", async () => {
  for (const [, , call] of calls) {
    await expect(call()).resolves.toBe("not_recording");
  }
  expect(mocks.loadTauri).not.toHaveBeenCalled();
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it.each(calls)(
  "旗が開いていれば %s を呼び既知の応答を受け取る",
  async (command, request, call) => {
    mocks.enabled = true;
    for (const status of ["not_recording", "invalid", "refused"]) {
      mocks.invoke.mockResolvedValueOnce({ status });
      await expect(call()).resolves.toBe(status);
      expect(mocks.invoke).toHaveBeenLastCalledWith(command, request);
    }
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
  },
);

it.each([
  [null],
  [[]],
  ["not_recording"],
  [{}],
  [{ status: 1 }],
  [{ status: "unknown" }],
])("不正な応答を error にする（%j）", async (response) => {
  mocks.enabled = true;
  mocks.invoke.mockResolvedValue(response);
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});

it("IPC の同期例外と拒否を error にする", async () => {
  mocks.enabled = true;
  mocks.invoke
    .mockImplementationOnce(() => {
      throw new Error("同期例外");
    })
    .mockRejectedValueOnce(new Error("拒否"));
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
  await expect(invokeAgentRunResume(resume)).resolves.toBe("error");
});
