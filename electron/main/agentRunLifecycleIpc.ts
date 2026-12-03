import type { IpcMainInvokeEvent } from "electron";
import { AGENT_RUN_NOTIFY_COMMAND } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  parseAgentRunResumeRequest,
  type AgentRunResumeCommand,
  type AgentRunResumeShellResponse,
} from "../shared/agentRunResumeWire.js";
import {
  dispatchInvoke,
  type CommandArgs,
  type Envelope,
  type ShellCommandHandlers,
} from "../shared/ipcContract.js";
import { notifyAgentRun } from "./agentRunLifecycleRoute.js";
import type { LegacyRunRecording } from "./ipc.js";
import type { ProfileEgressGate } from "./profileEgress.js";
import { getWindow } from "./windows.js";

async function handleResumeShell(
  command: AgentRunResumeCommand,
  raw: unknown,
): Promise<AgentRunResumeShellResponse> {
  try {
    if (parseAgentRunResumeRequest(command, raw))
      return { status: "not_recording" };
  } catch {
    // 入力の検査自体が失敗した場合も同じ応答にする。
  }
  return { status: "invalid" };
}

const resumeShell: ShellCommandHandlers = Object.fromEntries(
  Object.values(AGENT_RUN_RESUME_COMMANDS).map((command) => [
    command,
    (raw: unknown) => handleResumeShell(command, raw),
  ]),
);

export function dispatchAgentRunInvoke(
  cmd: string,
  args: unknown,
  event: Pick<IpcMainInvokeEvent, "sender">,
  legacyRunRecording: LegacyRunRecording,
  profileEgress: ProfileEgressGate | undefined,
): Promise<Envelope> | undefined {
  if (Object.hasOwn(resumeShell, cmd)) {
    return dispatchInvoke(cmd, args as CommandArgs, {
      backend: null,
      shell: resumeShell,
    });
  }
  if (cmd !== AGENT_RUN_NOTIFY_COMMAND) return;

  // 元の payload を厳密な入力検証に渡し、記録が有効な場合だけ送信元を読む。
  const shell: ShellCommandHandlers = {
    [AGENT_RUN_NOTIFY_COMMAND]: (raw) =>
      notifyAgentRun(
        raw,
        legacyRunRecording.enabled ? legacyRunRecording.lifecycle : undefined,
        () => {
          const { sender } = event;
          return {
            sender,
            win: getWindow("main") ?? null,
            callerIdentity: profileEgress?.issueCallerIdentity(sender.id),
          };
        },
        profileEgress,
      ),
  };
  return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
}
