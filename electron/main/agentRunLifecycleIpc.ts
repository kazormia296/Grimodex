import type { IpcMainInvokeEvent } from "electron";
import { AGENT_RUN_CHECKPOINT_COMMAND } from "../shared/agentRunCheckpointWire.js";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  parseAgentRunResumeRequest,
  type AgentRunResumeCommand,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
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
  hasResponseAudit,
  resumeInterruptedRun,
  type AgentRunResumeDeps,
} from "./agentRunResume.js";
import { readBatchResumeStatus } from "./agentRunResumeBatchCandidate.js";
import {
  allowsAgentRunProvider,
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
              ? {
                  canResumeBatch: (reader, scope, row) =>
                    readBatchResumeStatus(reader, scope, row, backend),
                  // 送信制限中は agent_runs も読めないため、再開時の門に任せる。
                  hasResponseAudit: async (reader, scope, view) =>
                    allowsAgentRunProvider(
                      gate,
                      reader.context.callerIdentity,
                    ) && hasResponseAudit(reader, scope, { view }, backend),
                }
              : undefined,
          ),
      ),
      [interruptedContent]: handler(
        interruptedContent,
        (request, lifecycle, context, gate) =>
          readInterruptedContent(
            request,
            lifecycle,
            context,
            gate,
            backend ?? undefined,
          ),
      ),
      [closeAfterPreserve]: handler(
        closeAfterPreserve,
        (request, lifecycle, context, gate) =>
          closeInterruptedAfterPreserve(
            request,
            lifecycle,
            context,
            gate,
            backend ?? undefined,
          ),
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
