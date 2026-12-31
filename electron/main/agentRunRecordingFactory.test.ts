import { afterEach, describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { nativeSqlPolicyV3 } from "./d2aSqlPolicyFixture.js";
import {
  createNativeTurnPersistenceReader,
  createProductAgentRunRecording,
  type ProductAgentRunRecordingOptions,
} from "./agentRunRecordingFactory.js";
import { activateGateForTest } from "./profileActivation.test.support.js";
import { createProfileEgressGate } from "./profileEgress.js";

vi.mock("electron", () => ({ dialog: {} }));

const turn = {
  senderId: 701,
  operationId: "operation",
  projectId: "project",
  chatSessionId: "chat",
  route: "legacy",
  userMessageId: "user",
  assistantMessageId: "assistant",
  providerId: "provider",
  modelId: "model",
  endpointHash: "endpoint-hash",
} as const;

afterEach(() => {
  vi.useRealTimers();
});

function approvalWaits() {
  return { close: vi.fn(), closeSender: vi.fn(), closeAll: vi.fn() };
}

function nativeBackend() {
  const noop = vi.fn(async () => "null");
  return {
    // 記録器は newRunId（製品では randomUUID）の値と返った runId の一致を求める。
    agentRunStart: vi.fn(async (payload: { runId: string }) =>
      JSON.stringify({ runId: payload.runId, version: 0, status: "running" }),
    ),
    agentRunStartSuperseding: noop,
    agentRunGetStatus: noop,
    agentRunAppendToolCalls: noop,
    agentRunAddAuditExecutionId: noop,
    agentRunMarkNotResumable: noop,
    agentRunBeginFinalizing: noop,
    agentRunFinishFinalizing: noop,
    agentRunFinishWithoutMessages: noop,
    agentRunInterrupt: vi.fn(async (payload: { runId: string }) =>
      JSON.stringify({
        runId: payload.runId,
        version: 1,
        status: "interrupted",
      }),
    ),
    agentRunRecoverFinalizing: noop,
    agentRunOpenApproval: noop,
    agentRunDecideApproval: noop,
    agentRunInvalidateApproval: noop,
    agentRunGetPendingApproval: noop,
    agentRunUpdateToolCall: noop,
    agentRunListFinalizing: noop,
    agentRunRecover: noop,
    agentRunTouchActivity: vi.fn(async () => "null"),
    agentRunReadTurnPersistence: vi.fn(async () =>
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: false,
        assistantContentPresent: false,
      }),
    ),
    getAiSettings: vi.fn(async () => "not json"),
    getWorkspaceLifecycleView: vi.fn(async () =>
      JSON.stringify({
        schemaVersion: 1,
        revision: 3,
        status: "ready",
        bindingToken: "token-1",
        activation: "ready",
      }),
    ),
  };
}

type Backend = ReturnType<typeof nativeBackend>;
type Profile = ProductAgentRunRecordingOptions["profile"];

function stubProfile(overrides: Partial<Profile> = {}) {
  const registerMainEgressParticipant = vi.fn();
  const readTrustedWorkspaceBinding = vi.fn(
    (): ReturnType<Profile["readTrustedWorkspaceBinding"]> => ({
      workspaceId: "/work/space",
      bindingToken: "token-1",
    }),
  );
  const profile: Profile = {
    unavailable: false,
    readTrustedWorkspaceBinding,
    registerMainEgressParticipant,
    ...overrides,
  };
  return {
    profile,
    registerMainEgressParticipant,
    readTrustedWorkspaceBinding,
  };
}

function build(
  options: Partial<ProductAgentRunRecordingOptions> & {
    backend?: Backend;
  } = {},
) {
  const backend = options.backend ?? nativeBackend();
  const warn = vi.fn();
  const waits = approvalWaits();
  const stub = stubProfile();
  const recording = createProductAgentRunRecording({
    backend: backend as unknown as NapiBackendLike,
    profile: stub.profile,
    approvalRuns: waits,
    logger: { warn },
    ...options,
  } as ProductAgentRunRecordingOptions);
  return { recording, backend, warn, waits, ...stub };
}

function openLifecycle(recording: ReturnType<typeof build>["recording"]) {
  const { legacyRunRecording } = recording;
  if (!legacyRunRecording.enabled)
    throw new Error("expected an open recording");
  const { lifecycle } = legacyRunRecording;
  if (!lifecycle?.switching) throw new Error("expected a lifecycle");
  const { recorder } = lifecycle;
  return { lifecycle, recorder, switching: lifecycle.switching };
}

describe("createProductAgentRunRecording（DR 5-4b-2）", () => {
  describe("閉じている時は何も作らず何も登録しない", () => {
    it.each([
      ["backend が無い", { unavailable: false, withBackend: false }],
      ["profile が利用不能", { unavailable: true, withBackend: true }],
    ] as const)("%s", async (_name, { unavailable, withBackend }) => {
      vi.useFakeTimers();
      const backend = nativeBackend();
      const stub = stubProfile({ unavailable });
      const recording = createProductAgentRunRecording({
        backend: withBackend ? (backend as unknown as NapiBackendLike) : null,
        profile: stub.profile,
        approvalRuns: approvalWaits(),
      });

      expect(recording.recordingState).toBe("unavailable");
      expect(recording.legacyRunRecording).toEqual({ enabled: false });
      expect(recording.approvalRecorder).toBeUndefined();
      expect(stub.registerMainEgressParticipant).not.toHaveBeenCalled();
      await expect(recording.shutdown()).resolves.toBeUndefined();
      for (const method of Object.values(backend)) {
        expect(method).not.toHaveBeenCalled();
      }
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("開いている時は参加者を 1 つだけ登録し、quiesce と forceStop が同じ中断を呼ぶ", async () => {
    const built = build();
    expect(built.recording.recordingState).toBe("recording");
    expect(built.recording.legacyRunRecording.enabled).toBe(true);
    expect(built.registerMainEgressParticipant).toHaveBeenCalledTimes(1);
    const [name, quiesce, forceStop] =
      built.registerMainEgressParticipant.mock.calls[0]!;
    expect(name).toBe("agent-run-recorder");

    const { recorder } = openLifecycle(built.recording);
    expect(built.recording.approvalRecorder).toBe(recorder);
    expect(built.recording.memoryRunRecorder).toBe(recorder);
    await expect(recorder.start(turn)).resolves.toMatchObject({
      kind: "recorded",
    });
    await quiesce({});
    await forceStop();
    // 同じ呼びを共有するので、Native への中断は 1 回で、語は profile_switched。
    expect(built.backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
    expect(built.backend.agentRunInterrupt).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "profile_switched" }),
    );
    expect(built.waits.closeAll).toHaveBeenCalled();
  });

  it("参加者の登録が拒まれたら、記録を作らない側へ倒れ、符号だけを log する", () => {
    const registerMainEgressParticipant = vi.fn(() => {
      throw new Error("main egress activation has already started");
    });
    const built = build({
      profile: stubProfile({ registerMainEgressParticipant }).profile,
    });
    expect(built.recording.recordingState).toBe("unavailable");
    expect(built.recording.legacyRunRecording).toEqual({ enabled: false });
    expect(built.recording.approvalRecorder).toBeUndefined();
    expect(built.warn).toHaveBeenCalledWith(
      "AGENT_RUN_PROFILE_PARTICIPANT_FAILED",
    );
  });

  it("承認の待ちは、渡された同じ実体が lifecycle にも入る", () => {
    const built = build();
    const { lifecycle } = openLifecycle(built.recording);
    expect(lifecycle.approvalRuns).toBe(built.waits);
  });

  describe("workspaceMatches は gate の信頼済み束縛の path との文字列の一致だけ", () => {
    it("一致する時だけ true。別 path・realpath の別の綴り・null は false", () => {
      const built = build();
      const { lifecycle } = openLifecycle(built.recording);
      expect(lifecycle.workspaceMatches("/work/space")).toBe(true);
      expect(lifecycle.workspaceMatches("/work/other")).toBe(false);
      // symlink 経由で開いた path は、開いた時の綴りのまま。realpath にそろえた綴りとは一致しない。
      expect(lifecycle.workspaceMatches("/real/space")).toBe(false);
      expect(lifecycle.workspaceMatches("")).toBe(false);
      built.readTrustedWorkspaceBinding.mockReturnValue(null);
      expect(lifecycle.workspaceMatches("/work/space")).toBe(false);
    });
  });

  describe("切替", () => {
    it("before の token は gate の束縛の token。Ready でなければ null", () => {
      const built = build();
      const { switching } = openLifecycle(built.recording);
      expect(switching.currentBindingToken()).toBe("token-1");
      built.readTrustedWorkspaceBinding.mockReturnValue(null);
      expect(switching.currentBindingToken()).toBeNull();
    });

    it("回収の下限は 30 分、見切りは 5 秒", () => {
      const { switching } = openLifecycle(build().recording);
      expect(switching.recovery).toEqual({
        minActivityAgeSecs: 1_800,
        deadlineMs: 5_000,
      });
    });

    it("snapshot は形を確かめて返し、崩れた形・欠落・例外は undefined", async () => {
      const built = build();
      const { switching } = openLifecycle(built.recording);
      await expect(switching.readLifecycleSnapshot()).resolves.toEqual({
        schemaVersion: 1,
        revision: 3,
        status: "ready",
        bindingToken: "token-1",
        activation: "ready",
      });
      built.backend.getWorkspaceLifecycleView.mockResolvedValueOnce(
        JSON.stringify({ status: "ready" }),
      );
      await expect(switching.readLifecycleSnapshot()).resolves.toBeUndefined();
      built.backend.getWorkspaceLifecycleView.mockRejectedValueOnce(
        new Error("private path"),
      );
      await expect(switching.readLifecycleSnapshot()).resolves.toBeUndefined();
      (built.backend as Partial<Backend>).getWorkspaceLifecycleView = undefined;
      await expect(switching.readLifecycleSnapshot()).resolves.toBeUndefined();
    });
  });

  it("開始の束縛の解決は、backend の AI 設定を読む（読めなければ undefined）", async () => {
    const built = build();
    const { lifecycle } = openLifecycle(built.recording);
    await expect(
      lifecycle.resolveStartBinding({
        senderId: 1,
        request: {
          event: "start",
          operationId: "operation",
          projectId: "project",
          expectedWorkspacePath: "/work/space",
        } as never,
      }),
    ).resolves.toBeUndefined();
    expect(built.backend.getAiSettings).toHaveBeenCalledTimes(1);
  });

  describe("heartbeat", () => {
    it("回が記録されると timer が 1 つでき、終了で止まる。閉じていれば作らない", async () => {
      vi.useFakeTimers();
      const built = build({ heartbeatIntervalMs: 50 });
      expect(vi.getTimerCount()).toBe(0);
      const { recorder } = openLifecycle(built.recording);
      await recorder.start(turn);
      expect(vi.getTimerCount()).toBe(1);
      await built.recording.shutdown();
      await vi.advanceTimersByTimeAsync(100);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("終了", () => {
    it("開いていれば app_shutdown で回を中断し、2 回目は同じ結果を返す", async () => {
      const built = build();
      const { recorder } = openLifecycle(built.recording);
      await recorder.start(turn);
      await built.recording.shutdown();
      await built.recording.shutdown();
      expect(built.backend.agentRunInterrupt).toHaveBeenCalledTimes(1);
      expect(built.backend.agentRunInterrupt).toHaveBeenCalledWith(
        expect.objectContaining({ reason: "app_shutdown" }),
      );
    });
  });
});

describe("createNativeTurnPersistenceReader", () => {
  const key = {
    projectId: "project",
    chatSessionId: "chat",
    userMessageId: "user",
    assistantMessageId: "assistant",
  };
  const read = (raw: unknown) =>
    createNativeTurnPersistenceReader({
      agentRunReadTurnPersistence: vi.fn(async () => raw),
    } as unknown as NapiBackendLike)(key);

  it("真偽の 2 つだけを返し、Native へは 4 つの ID だけを渡す", async () => {
    const agentRunReadTurnPersistence = vi.fn(async () =>
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: true,
        assistantContentPresent: true,
      }),
    );
    await expect(
      createNativeTurnPersistenceReader({
        agentRunReadTurnPersistence,
      } as unknown as NapiBackendLike)(key),
    ).resolves.toEqual({
      userMessageComplete: true,
      assistantMessageComplete: true,
    });
    expect(agentRunReadTurnPersistence).toHaveBeenCalledWith(key);
  });

  it.each([true, false])(
    "部分保存は本文の有無（%s）にかかわらず完全保存に数えない",
    async (contentPresent) => {
      await expect(
        read(
          JSON.stringify({
            userMessageComplete: true,
            assistantMessageComplete: false,
            assistantContentPresent: contentPresent,
            assistantPartial: true,
          }),
        ),
      ).resolves.toEqual({
        userMessageComplete: true,
        assistantMessageComplete: false,
      });
    },
  );

  it.each([
    ["JSON でない文字列", "not json"],
    ["object でない", "[]"],
    ["欠けた欄", JSON.stringify({ userMessageComplete: true })],
    [
      "真偽でない欄",
      JSON.stringify({
        userMessageComplete: "yes",
        assistantMessageComplete: true,
        assistantContentPresent: false,
      }),
    ],
    [
      "本文があるのに保存済みでない食い違い",
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: false,
        assistantContentPresent: true,
      }),
    ],
    [
      "真偽でない部分保存",
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: false,
        assistantContentPresent: false,
        assistantPartial: "true",
      }),
    ],
    [
      "部分保存と完全保存が同時",
      JSON.stringify({
        userMessageComplete: true,
        assistantMessageComplete: true,
        assistantContentPresent: false,
        assistantPartial: true,
      }),
    ],
    ["文字列でない返り値", 7],
  ])("%s は投げる", async (_name, raw) => {
    await expect(read(raw)).rejects.toThrow();
  });

  it("口が無ければ投げる", async () => {
    await expect(createNativeTurnPersistenceReader({})(key)).rejects.toThrow(
      "AGENT_RUN_PERSISTENCE_UNAVAILABLE",
    );
  });
});

describe("実 gate の有効化（stage 3）が記録の参加者を呼ぶ", () => {
  it("profile の制限の有効化で、記録中の回が profile_switched で中断される", async () => {
    const native = nativeBackend();
    const gate = await createProfileEgressGate({
      initializeProfileEgress: async () =>
        JSON.stringify({
          profileId: "profile-1",
          callerEpoch: 4,
          restricted: false,
          handlesInvalidated: false,
          inFlightStopped: true,
          sqlPolicy: nativeSqlPolicyV3(),
        }),
      registerProfileEgressCaller: () => undefined,
      invalidateProfileEgressCallers: () => undefined,
      // stage 3 の後の確定は、この試験の対象ではない。
      profileActivationCommit: async () => {
        throw new Error("commit is not under test");
      },
    } as unknown as NapiBackendLike);
    const recording = createProductAgentRunRecording({
      backend: native as unknown as NapiBackendLike,
      profile: gate as unknown as Profile,
      approvalRuns: approvalWaits(),
    });
    const { recorder } = openLifecycle(recording);
    await expect(recorder.start(turn)).resolves.toMatchObject({
      kind: "recorded",
    });

    await activateGateForTest(gate).catch(() => undefined);

    expect(native.agentRunInterrupt).toHaveBeenCalledTimes(1);
    expect(native.agentRunInterrupt).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "profile_switched" }),
    );
  });
});
