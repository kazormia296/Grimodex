import { randomUUID } from "node:crypto";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { AgentRunApprovalWaits } from "./agentRunApprovalWaits.js";
import { AGENT_RUN_TAKEOVER_STALE_SECS } from "./agentRunHeartbeat.js";
import { createAgentRunRecording } from "./agentRunRecording.js";
import type { MastraMemoryRunLookup } from "./agentRunRecorder.js";
import type {
  AgentRunApprovalPort,
  AgentRunResolver,
} from "./agentRunRecorderPort.js";
import { createAgentRunStartBindingResolver } from "./agentRunStartBinding.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import type { LegacyRunRecording } from "./ipc.js";
import type { ProductProfileEgressGate } from "./profileEgress.js";
import { parseWorkspaceLifecycleView } from "./workspaceLifecycleView.js";

/** 切替の settle が回収を待つ上限（DR 5-4b-2）。見切っても切替の結果は変えない。 */
const RECOVERY_DEADLINE_MS = 5_000;

type RecordingBackend = Parameters<
  typeof createAgentRunRecording
>[0]["backend"];

export interface ProductAgentRunRecording {
  readonly recordingState?: "recording" | "unavailable";
  /** `registerIpcRouter` の `legacyRunRecording`。閉じている時は今と同じ `{ enabled: false }`。 */
  readonly legacyRunRecording: LegacyRunRecording;
  readonly approvalRecorder?: AgentRunApprovalPort & AgentRunResolver;
  readonly memoryRunRecorder?: MastraMemoryRunLookup;
  /**
   * quit の finalizer が、画面と Mastra の終了の後・Native の shutdown の前に 1 回呼ぶ。
   * 閉じていれば何もしない。reject しない。
   */
  shutdown(): Promise<void>;
}

export interface ProductAgentRunRecordingOptions {
  readonly backend: NapiBackendLike | null | undefined;
  readonly profile: Pick<
    ProductProfileEgressGate,
    | "unavailable"
    | "readTrustedWorkspaceBinding"
    | "registerMainEgressParticipant"
  >;
  /** 承認の待ちの実体。記録と承認の配線で同じ 1 個を共有する。 */
  readonly approvalRuns: AgentRunApprovalWaits;
  /** 符号だけを受け取る。既定は `console.warn`。 */
  readonly logger?: { warn(message: string): void };
  readonly heartbeatIntervalMs?: number;
  readonly shutdownDeadlineMs?: number;
}

const closed: ProductAgentRunRecording = {
  recordingState: "unavailable",
  legacyRunRecording: { enabled: false },
  shutdown: async () => undefined,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Native の `agentRunReadTurnPersistence` を、`agentRunInterrupted.ts` の `readPersistence` と
 * 同じ検査で読む。崩れた形・口の欠落は投げる（記録器は「保存の証拠なし」として扱う）。
 */
export function createNativeTurnPersistenceReader(
  backend: Pick<NapiBackendLike, "agentRunReadTurnPersistence">,
) {
  return async ({
    projectId,
    chatSessionId,
    userMessageId,
    assistantMessageId,
  }: {
    projectId: string;
    chatSessionId: string;
    userMessageId: string;
    assistantMessageId: string;
  }) => {
    const raw = await backend.agentRunReadTurnPersistence?.({
      projectId,
      chatSessionId,
      userMessageId,
      assistantMessageId,
    });
    const value: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    if (
      !isRecord(value) ||
      typeof value.userMessageComplete !== "boolean" ||
      typeof value.assistantMessageComplete !== "boolean" ||
      typeof value.assistantContentPresent !== "boolean" ||
      (value.assistantPartial !== undefined &&
        typeof value.assistantPartial !== "boolean") ||
      (value.assistantPartial && value.assistantMessageComplete) ||
      (value.assistantContentPresent &&
        !value.assistantMessageComplete &&
        !value.assistantPartial)
    ) {
      throw new Error("AGENT_RUN_PERSISTENCE_UNAVAILABLE");
    }
    return {
      userMessageComplete: value.userMessageComplete,
      assistantMessageComplete: value.assistantMessageComplete,
    };
  };
}

/**
 * 記録の組み立て（DR 5-4b-2）。旗は呼び手（`index.ts` の条件式）が決め、閉じていれば
 * この関数は呼ばれない。backend が無いか profile が利用不能なら、何も作らず何も登録しない。
 */
export function createProductAgentRunRecording({
  backend,
  profile,
  approvalRuns,
  logger = { warn: (code) => console.warn(code) },
  heartbeatIntervalMs,
  shutdownDeadlineMs,
}: ProductAgentRunRecordingOptions): ProductAgentRunRecording {
  if (!backend || profile.unavailable) return closed;

  const recording = createAgentRunRecording({
    // Native の口の欠落は、各呼びの失敗として記録の失敗符号になる（`.node` は版をそろえて配る）。
    backend: backend as unknown as RecordingBackend,
    isEnabled: () => true,
    toolInputDigest: agentToolInputDigest,
    newRunId: randomUUID,
    approvalRuns,
    logger,
    ...(heartbeatIntervalMs !== undefined && { heartbeatIntervalMs }),
    ...(shutdownDeadlineMs !== undefined && { shutdownDeadlineMs }),
    readTurnPersistence: createNativeTurnPersistenceReader(backend),
    lifecycleDeps: {
      resolveStartBinding: createAgentRunStartBindingResolver({
        getAiSettings: async () => backend.getAiSettings?.(),
      }),
      // renderer の `expectedWorkspacePath` は `open_workspace` に渡した path で、gate の
      // `workspaceId` も同じ値（realpath にはそろえない）。Ready と証明された束縛だけを見る。
      workspaceMatches: (expectedWorkspacePath) => {
        const binding = profile.readTrustedWorkspaceBinding();
        return (
          binding !== null && binding.workspaceId === expectedWorkspacePath
        );
      },
      switching: {
        currentBindingToken: () =>
          profile.readTrustedWorkspaceBinding()?.bindingToken ?? null,
        async readLifecycleSnapshot() {
          try {
            const raw = await backend.getWorkspaceLifecycleView?.();
            return raw === undefined
              ? undefined
              : parseWorkspaceLifecycleView(raw);
          } catch {
            // 読めない snapshot は結果を決めない（unknown）。
            return undefined;
          }
        },
        recovery: {
          minActivityAgeSecs: AGENT_RUN_TAKEOVER_STALE_SECS,
          deadlineMs: RECOVERY_DEADLINE_MS,
        },
      },
    },
  });

  try {
    // 登録が閉じた後・重複・名前の誤りでは、中断されない記録を残さず、作らない側へ倒す。
    profile.registerMainEgressParticipant(
      "agent-run-recorder",
      () => recording.interruptForProfile(),
      () => recording.interruptForProfile(),
    );
  } catch {
    logger.warn("AGENT_RUN_PROFILE_PARTICIPANT_FAILED");
    recording.recorder.forgetAll();
    return closed;
  }

  return {
    recordingState: "recording",
    legacyRunRecording: {
      enabled: true,
      recorder: recording.recorder,
      lifecycle: recording.lifecycle,
    },
    approvalRecorder: recording.recorder,
    memoryRunRecorder: recording.recorder,
    shutdown: recording.shutdown,
  };
}
