import type { IpcMainInvokeEvent } from "electron";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  parseAgentApprovalAnswerRequest,
  parseAgentApprovalAnswerResult,
  parseAgentApprovalBeginRequest,
  parseAgentApprovalBeginResult,
  parseAgentApprovalGetRequest,
  parseAgentApprovalGetResult,
} from "../shared/agentApprovalChannel.js";
import type {
  AgentApprovalAnswerRequest,
  AgentApprovalAnswerResult,
  AgentApprovalBeginRequest,
  AgentApprovalBeginResult,
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
} from "../shared/agentApprovalWire.js";
import {
  dispatchInvoke,
  type CommandArgs,
  type Envelope,
  type ShellCommandHandlers,
} from "../shared/ipcContract.js";

type Sender = { senderId: number };

export interface AgentApprovalIpcWiring {
  begin(
    input: Sender & AgentApprovalBeginRequest,
  ): Promise<AgentApprovalBeginResult>;
  answer(
    input: Sender & AgentApprovalAnswerRequest,
  ): AgentApprovalAnswerResult | Promise<AgentApprovalAnswerResult>;
  get(
    input: Sender & AgentApprovalGetRequest,
  ): AgentApprovalGetResult | Promise<AgentApprovalGetResult>;
}

export function dispatchAgentApprovalInvoke(
  cmd: string,
  args: unknown,
  event: Pick<IpcMainInvokeEvent, "sender">,
  wiring: AgentApprovalIpcWiring | undefined,
): Promise<Envelope> | undefined {
  if (
    cmd !== AGENT_APPROVAL_BEGIN_COMMAND &&
    cmd !== AGENT_APPROVAL_ANSWER_COMMAND &&
    cmd !== AGENT_APPROVAL_GET_COMMAND
  ) {
    return undefined;
  }

  const handler =
    <Request, Result>(
      parseRequest: (raw: unknown) => Request | null,
      parseResult: (raw: unknown) => Result | null,
      invoke: (
        wiring: AgentApprovalIpcWiring,
        input: Request & Sender,
      ) => Result | Promise<Result>,
      fallback: NoInfer<Result>,
    ) =>
    async (raw: unknown): Promise<Result> => {
      try {
        if (!wiring) return fallback;
        const request = parseRequest(raw);
        if (!request) return fallback;
        const { sender } = event;
        if (sender.isDestroyed()) return fallback;
        const result = await invoke(wiring, {
          ...request,
          senderId: sender.id,
        });
        return sender.isDestroyed()
          ? fallback
          : (parseResult(result) ?? fallback);
      } catch {
        return fallback;
      }
    };

  const shell: ShellCommandHandlers = {
    [AGENT_APPROVAL_BEGIN_COMMAND]: handler(
      parseAgentApprovalBeginRequest,
      parseAgentApprovalBeginResult,
      (port, input) => port.begin(input),
      { kind: "refused", reason: "unavailable" },
    ),
    [AGENT_APPROVAL_ANSWER_COMMAND]: handler(
      parseAgentApprovalAnswerRequest,
      parseAgentApprovalAnswerResult,
      (port, input) => port.answer(input),
      "unknown",
    ),
    [AGENT_APPROVAL_GET_COMMAND]: handler(
      parseAgentApprovalGetRequest,
      parseAgentApprovalGetResult,
      (port, input) => port.get(input),
      { kind: "unavailable" },
    ),
  };
  return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
}
