import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";
import {
  getCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { IpcInvokeError } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { agentProposeSceneBody, type ProseStageResult } from "./prose";
import {
  _resetProseAdmissionForTests,
  captureProseOwner,
  getProseAdmission,
  type AutoFacts,
} from "./proseAdmission";

const h = vi.hoisted(() => ({
  enabled: true,
  invoke: vi.fn(),
  session: vi.fn(),
  blocked: vi.fn(),
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: h.invoke,
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: h.session,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: h.blocked,
}));
vi.mock("./proseAdmission", async (original) => {
  const actual = await original<typeof import("./proseAdmission")>();
  return {
    ...actual,
    get PROSE_ADMISSION_ENABLED() {
      return h.enabled;
    },
    getProseAdmission: vi.fn(actual.getProseAdmission),
    captureProseOwner: vi.fn(actual.captureProseOwner),
  };
});

const projectId = "project";
const command = "agent_propose_scene_body";
const sessionId = "sent";
const auto: AutoFacts = {
  enabled: true,
  appliable: true,
  deferred: false,
  stale: false,
  sourceAllowsAuto: true,
};
const metadata = {
  requestId: "request",
  agentAuthorityCapability: "capability",
  chatMessageId: "chat",
  toolCallId: "call",
  executionId: "execution",
  mainOwnedProvenanceId: "provenance",
};
let revision = 0;
let sceneId: string;
let result: ProseStageResult;

function publish() {
  useProjectStore.setState({
    currentProjectId: projectId,
    projectPublication: { projectId, revision: ++revision },
  });
}

beforeEach(() => {
  _resetProseAdmissionForTests();
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  publish();
  sceneId = `scene-${revision}`;
  result = { sceneId, stagingId: `proposal-${revision}`, status: "proposed" };
  h.enabled = true;
  h.invoke.mockReset().mockResolvedValue(result);
  h.session.mockReset().mockReturnValue(sessionId);
  h.blocked.mockReset().mockReturnValue(false);
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(captureProseOwner).mockReset();
  publishCurrentProjectId(useProjectStore.getState().currentProjectId);
  useTreeStore.setState({ nodes: [] });
  setCurrentWorkspaceIdentity(null);
});

function send() {
  return agentProposeSceneBody({ ...metadata, sceneId, text: "text" });
}

function checkPayload(expectedProject = projectId) {
  expect(h.invoke.mock.calls).toEqual([
    [
      command,
      {
        payload: {
          ...metadata,
          projectId: expectedProject,
          sessionId,
          sceneId,
          proposedContent: "text",
          mode: "append",
          sourceSurface: "in-app-agent",
          replaceFrom: null,
          replaceTo: null,
        },
      },
    ],
  ]);
}

function allows(sourceSessionId = sessionId) {
  return getProseAdmission().sourceAllowsAuto(captureProseOwner()!, sceneId, {
    sourceSurface: "mcp",
    sourceSessionId,
  });
}

function pendingResponse() {
  let resolve!: (result: ProseStageResult) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ProseStageResult>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  h.invoke.mockReturnValueOnce(promise);
  return { resolve, reject };
}

it.each(["成功", "失敗"])(
  "閉じている間は受付を使わずに作成を送る（%s）",
  async (kind) => {
    h.enabled = false;
    const error = new Error("invoke");
    if (kind === "失敗") h.invoke.mockRejectedValueOnce(error);
    const response = send();
    checkPayload();
    if (kind === "成功") await expect(response).resolves.toBe(result);
    else await expect(response).rejects.toBe(error);
    expect(getProseAdmission).not.toHaveBeenCalled();
    expect(captureProseOwner).not.toHaveBeenCalled();
    expect(h.session).toHaveBeenCalledTimes(1);
  },
);

it("送る前に作成を登録し、引数を変えない", async () => {
  const queue = getProseAdmission();
  let pending;
  h.invoke.mockImplementationOnce(async () => {
    pending = queue.unresolvedCreations();
    return result;
  });
  const response = send();
  checkPayload();
  expect(pending).toBe(1);
  await expect(response).resolves.toBe(result);
  expect(h.session).toHaveBeenCalledTimes(1);
});

it("作成の返事を行の待ちに合流する", async () => {
  const queue = getProseAdmission();
  const response = send();
  _resetProseAdmissionForTests();
  await expect(response).resolves.toBe(result);
  const wait = queue.select(() => true)!;
  expect(wait).toMatchObject({
    owner: captureProseOwner(),
    sceneId,
    stagingId: result.stagingId,
  });
  expect(queue.select((row) => row !== wait)).toBeUndefined();
  expect(queue.decide(wait, auto)).toBe("read");
  expect(queue.unresolvedCreations()).toBe(0);
});

it.each(["failed", "unknown", "Error", "同期"])(
  "送った後の例外をそのまま返し、結果の分からない作成として記録する（%s）",
  async (kind) => {
    const error =
      kind === "failed" || kind === "unknown"
        ? new IpcInvokeError(command, {
            code: "UNKNOWN",
            message: "invoke",
            outcome: kind,
            retryable: false,
          })
        : new Error("invoke");
    if (kind === "同期")
      h.invoke.mockImplementationOnce(() => {
        throw error;
      });
    else h.invoke.mockRejectedValueOnce(error);
    expect(allows()).toBe(true);
    await expect(send()).rejects.toBe(error);
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(getProseAdmission().unresolvedCreations()).toBe(0);
    expect(getProseAdmission().select(() => true)).toBeUndefined();
    expect(allows()).toBe(false);
  },
);

it.each(["null", "別の場面"])(
  "正しくない返事もそのまま返す（%s）",
  async (kind) => {
    const value = kind === "null" ? null : { ...result, sceneId: "other" };
    h.invoke.mockResolvedValueOnce(value);
    expect(allows()).toBe(true);
    await expect(send()).resolves.toBe(value);
    expect(getProseAdmission().unresolvedCreations()).toBe(0);
    expect(getProseAdmission().select(() => true)).toBeUndefined();
    expect(allows()).toBe(false);
  },
);

it.each(["方針", "ファイル連携"])(
  "送る前の拒否では作成を登録しない（%s）",
  async (kind) => {
    const queue = getProseAdmission();
    const begin = vi.spyOn(queue, "beginCreation");
    useTreeStore.setState({
      nodes: [makeNodeData({ id: sceneId, sourceUri: "file:///scene" })],
    });
    const policy = kind === "方針";
    h.blocked.mockReturnValue(policy);
    const response = send();
    await expect(response).rejects.toBeInstanceOf(
      policy ? AiPolicyWriteBlockedError : Error,
    );
    await expect(response).rejects.toMatchObject({
      message: policy
        ? "bodyWrite policy is off"
        : "file-backed scenes are excluded from agent prose staging (v1)",
    });
    expect(h.blocked).toHaveBeenCalledWith("bodyWrite");
    expect(begin).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(queue.unresolvedCreations()).toBe(0);
  },
);

it("送った時の session で記録する", async () => {
  const pending = pendingResponse();
  const response = send();
  checkPayload();
  h.session.mockReturnValue("next");
  const error = new Error("invoke");
  pending.reject(error);
  await expect(response).rejects.toBe(error);
  expect(allows("next")).toBe(true);
  expect(allows()).toBe(false);
  expect(h.session).toHaveBeenCalledTimes(1);
});

it.each(["作業場なし", "公開回が別の作品", "送信先が別の作品"])(
  "所有元が決まらない時も作成を送る（%s）",
  async (kind) => {
    if (kind === "作業場なし") setCurrentWorkspaceIdentity(null);
    else if (kind === "公開回が別の作品") {
      useProjectStore.setState({
        projectPublication: { projectId: "other", revision },
      });
    } else publishCurrentProjectId("other");
    if (kind === "送信先が別の作品") {
      expect(captureProseOwner()?.projectId).toBe(projectId);
      expect(getCurrentProjectId()).toBe("other");
    } else expect(captureProseOwner()).toBeNull();
    const queue = getProseAdmission();
    const begin = vi.spyOn(queue, "beginCreation");
    let pending;
    h.invoke.mockImplementationOnce(async () => {
      pending = queue.unresolvedCreations();
      return result;
    });
    await expect(send()).resolves.toBe(result);
    checkPayload(getCurrentProjectId());
    expect(pending).toBe(0);
    expect(begin).not.toHaveBeenCalled();
    expect(queue.unresolvedCreations()).toBe(0);
    expect(queue.select(() => true)).toBeUndefined();
  },
);

it("公開回が替わった後の返事は、前の作成だけを終える", async () => {
  const queue = getProseAdmission();
  for (const success of [true, false]) {
    const pending = pendingResponse();
    const response = send();
    publish();
    if (success) {
      pending.resolve(result);
      await expect(response).resolves.toBe(result);
    } else {
      const error = new Error("invoke");
      pending.reject(error);
      await expect(response).rejects.toBe(error);
    }
    expect(queue.unresolvedCreations()).toBe(0);
    expect(queue.select(() => true)).toBeUndefined();
    expect(allows()).toBe(true);
  }
});

it.each([
  "captureProseOwner",
  "beginCreation",
  "completeCreation",
  "failCreation",
] as const)("受付の例外で作成の結果を変えない（%s）", async (method) => {
  const queue = getProseAdmission();
  const fail = vi.spyOn(queue, "failCreation");
  const target =
    method === "captureProseOwner"
      ? vi.mocked(captureProseOwner)
      : method === "failCreation"
        ? fail
        : vi.spyOn(queue, method);
  target.mockImplementationOnce(() => {
    throw new Error("admission");
  });
  if (method === "failCreation") {
    const error = new Error("invoke");
    h.invoke.mockRejectedValueOnce(error);
    await expect(send()).rejects.toBe(error);
  } else {
    await expect(send()).resolves.toBe(result);
    expect(fail).not.toHaveBeenCalled();
  }
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(target).toHaveBeenCalledTimes(1);
});

it.each(["成功", "例外", "待ち中"])(
  "返事を待つ間も、ほかの行の判定を変えない（%s）",
  async (kind) => {
    const queue = getProseAdmission();
    const owner = captureProseOwner()!;
    const rows = [queue.admit(owner, sceneId, "before")!];
    const check = () => {
      for (const row of rows) {
        const sourceAllowsAuto = allows("external");
        expect(sourceAllowsAuto).toBe(true);
        expect(queue.decide(row, { ...auto, sourceAllowsAuto })).toBe("auto");
      }
    };
    check();
    const pending = pendingResponse();
    const response = send();
    rows.push(queue.admit(owner, sceneId, "during")!);
    expect(queue.unresolvedCreations()).toBe(1);
    check();
    if (kind === "成功") {
      pending.resolve(result);
      await expect(response).resolves.toBe(result);
    } else if (kind === "例外") {
      const error = new Error("invoke");
      pending.reject(error);
      await expect(response).rejects.toBe(error);
    } else rows.push(queue.admit(owner, sceneId, "later")!);
    expect(queue.unresolvedCreations()).toBe(kind === "待ち中" ? 1 : 0);
    check();
  },
);
