import type { IpcMainInvokeEvent } from "electron";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  parseAgentRunResumeRequest,
  type AgentRunResumeCommand,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
  type AgentRunResumeWriteCommand,
} from "../shared/agentRunResumeWire.js";
import {
  dispatchInvoke,
  type CommandArgs,
  type Envelope,
  type ShellCommandHandlers,
} from "../shared/ipcContract.js";
import {
  readInterruptedContent,
  readInterruptedStatus,
} from "./agentRunInterrupted.js";
import { notifyAgentRun } from "./agentRunLifecycleRoute.js";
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
    const readHandler =
      <C extends typeof interruptedStatus | typeof interruptedContent>(
        command: C,
        read: (
          request: AgentRunResumeRequests[NoInfer<C>],
          lifecycle: NonNullable<ReturnType<typeof getLifecycle>>,
          context: typeof getContext,
          gate: typeof profileEgress,
        ) => Promise<AgentRunResumeResponses[NoInfer<C>]>,
      ) =>
      async (raw: unknown): Promise<AgentRunResumeResponses[C]> => {
        const request = readRequest(command, raw);
        if (!request) return { status: "invalid" };
        try {
          const lifecycle = getLifecycle();
          if (!lifecycle) return { status: "not_recording" };
          return await read(request, lifecycle, getContext, profileEgress);
        } catch {
          return { status: "unavailable" };
        }
      };
    const stubHandler =
      (command: AgentRunResumeWriteCommand) =>
      async (
        raw: unknown,
      ): Promise<AgentRunResumeResponses[typeof command]> => ({
        status: readRequest(command, raw) ? "not_recording" : "invalid",
      });
    const shell = {
      [interruptedStatus]: readHandler(
        interruptedStatus,
        readInterruptedStatus,
      ),
      [interruptedContent]: readHandler(
        interruptedContent,
        readInterruptedContent,
      ),
      [closeAfterPreserve]: stubHandler(closeAfterPreserve),
      [resume]: stubHandler(resume),
    } satisfies Required<Pick<ShellCommandHandlers, AgentRunResumeCommand>>;
    return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
  }
  if (cmd !== AGENT_RUN_NOTIFY_COMMAND) return;

  // 元の payload を厳密な入力検証に渡し、記録が有効な場合だけ送信元を読む。
  const shell: ShellCommandHandlers = {
    [AGENT_RUN_NOTIFY_COMMAND]: (raw) =>
      notifyAgentRun(raw, getLifecycle(), getContext, profileEgress),
  };
  return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
}
