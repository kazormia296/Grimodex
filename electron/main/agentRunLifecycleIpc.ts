import type { IpcMainInvokeEvent } from "electron";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  AGENT_RUN_FIXED_TEXT_KEYS,
  FIXED_TEXT_MAX_BYTES,
  parseAgentRunResumeRequest,
  type AgentRunResumeCommand,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
  type AgentRunFixedTexts,
} from "../shared/agentRunResumeWire.js";
import {
  dispatchInvoke,
  type CommandArgs,
  type Envelope,
  type ShellCommandHandlers,
} from "../shared/ipcContract.js";
import {
  closeInterruptedAfterPreserve,
  readInterruptedContent,
  readInterruptedStatus,
} from "./agentRunInterrupted.js";
import {
  resumeInterruptedRun,
  type AgentRunResumeDeps,
} from "./agentRunResume.js";
import {
  readBatchResumeBeforeClaim,
  readBatchResumeCandidate,
} from "./agentRunResumeBatchCandidate.js";
import {
  notifyAgentRun,
  recordAgentRunCheckpoint,
} from "./agentRunLifecycleRoute.js";
import type { LegacyRunRecording } from "./ipc.js";
import type { ProfileEgressGate } from "./profileEgress.js";
import { getWindow } from "./windows.js";

const resumeCommands = new Set<string>(
  Object.values(AGENT_RUN_RESUME_COMMANDS),
);
const { interruptedStatus, interruptedContent, closeAfterPreserve, resume } =
  AGENT_RUN_RESUME_COMMANDS;

// 照会は画面の固定の文を持たないので、上限の長さの代わりの文で大きさを見積もる。
// 画面の文が JSON で escape される文字を含まないことが前提（DR-A3R-22 の 5）。
const statusFixedText = "x".repeat(FIXED_TEXT_MAX_BYTES);
const statusFixedTexts = Object.fromEntries(
  AGENT_RUN_FIXED_TEXT_KEYS.map((key) => [key, statusFixedText]),
) as AgentRunFixedTexts;

function readRequest<C extends AgentRunResumeCommand>(
  command: C,
  raw: unknown,
) {
  try {
    return parseAgentRunResumeRequest(command, raw);
  } catch {
    // 入力の検査自体が失敗した場合も同じ応答にする。
    return undefined;
  }
}

export function dispatchAgentRunInvoke(
  cmd: string,
  args: unknown,
  event: Pick<IpcMainInvokeEvent, "sender">,
  legacyRunRecording: LegacyRunRecording,
  profileEgress: ProfileEgressGate | undefined,
  resumeDeps?: AgentRunResumeDeps,
): Promise<Envelope> | undefined {
  const getContext = () => {
    const { sender } = event;
    return {
      sender,
      win: getWindow("main") ?? null,
      callerIdentity: profileEgress?.issueCallerIdentity(sender.id),
    };
  };
  const getLifecycle = () =>
    legacyRunRecording.enabled ? legacyRunRecording.lifecycle : undefined;
  if (resumeCommands.has(cmd)) {
    const handler =
      <C extends AgentRunResumeCommand>(
        command: C,
        handle: (
          request: AgentRunResumeRequests[NoInfer<C>],
          lifecycle: NonNullable<ReturnType<typeof getLifecycle>>,
          context: typeof getContext,
          gate: typeof profileEgress,
        ) => Promise<AgentRunResumeResponses[NoInfer<C>]>,
      ) =>
      async (raw: unknown): Promise<AgentRunResumeResponses[C]> => {
        try {
          const lifecycle = getLifecycle();
          if (command === closeAfterPreserve && !lifecycle)
            return { status: "not_recording" };
          const request = readRequest(command, raw);
          if (!request) return { status: "invalid" };
          if (!lifecycle) return { status: "not_recording" };
          return await handle(request, lifecycle, getContext, profileEgress);
        } catch {
          return { status: "unavailable" };
        }
      };
    const backend = resumeDeps?.backend;
    const shell = {
      [interruptedStatus]: handler(
        interruptedStatus,
        (request, lifecycle, context, gate) =>
          readInterruptedStatus(
            request,
            lifecycle,
            context,
            gate,
            backend
              ? async (reader, scope, row) => {
                  const result = await readBatchResumeBeforeClaim(row, () =>
                    readBatchResumeCandidate(
                      reader,
                      {
                        ...scope,
                        runId: row.runId,
                        fixedTexts: statusFixedTexts,
                      },
                      row,
                      backend,
                    ),
                  );
                  if (
                    result.kind === "stop" &&
                    result.reason === "injection_awaiting"
                  )
                    return result.reason;
                  return result.kind === "candidate";
                }
              : undefined,
          ),
      ),
      [interruptedContent]: handler(interruptedContent, readInterruptedContent),
      [closeAfterPreserve]: handler(
        closeAfterPreserve,
        closeInterruptedAfterPreserve,
      ),
      [resume]: handler(resume, (request, lifecycle, context, gate) =>
        resumeDeps
          ? resumeInterruptedRun(request, lifecycle, context, gate, resumeDeps)
          : Promise.resolve({ status: "unavailable" }),
      ),
    } satisfies Required<Pick<ShellCommandHandlers, AgentRunResumeCommand>>;
    return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
  }
  if (cmd !== AGENT_RUN_NOTIFY_COMMAND && cmd !== AGENT_RUN_CHECKPOINT_COMMAND)
    return;

  // 元の payload を厳密な入力検証に渡し、記録が有効な場合だけ送信元を読む。
  const shell: ShellCommandHandlers = {
    [AGENT_RUN_CHECKPOINT_COMMAND]: (raw) =>
      recordAgentRunCheckpoint(raw, getLifecycle, getContext, profileEgress),
    [AGENT_RUN_NOTIFY_COMMAND]: (raw) =>
      notifyAgentRun(raw, getLifecycle(), getContext, profileEgress),
  };
  return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
}
