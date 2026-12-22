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
import type { ProfileEgressGate } from "./profileEgress.js";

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

/**
 * profile の分類では内部の命令は制限中も通る。承認のカードは制限中・有効化中・
 * 利用不能の間は出さないので、入口で閉じた結果にする（実体は見ない）。
 */
function profileClosed(
  gate:
    | Pick<ProfileEgressGate, "restricted" | "unavailable" | "activating">
    | undefined,
): boolean {
  return (
    gate !== undefined &&
    (gate.restricted || gate.unavailable || gate.activating === true)
  );
}

// 組み立ての失敗を画面へ返す時の固定の文。例外の中身は載せない。
const AGENT_APPROVAL_FAILED = "agent approval request failed";

export function dispatchAgentApprovalInvoke(
  cmd: string,
  args: unknown,
  event: Pick<IpcMainInvokeEvent, "sender">,
  wiring: AgentApprovalIpcWiring | undefined,
  profileEgress?: Pick<
    ProfileEgressGate,
    "restricted" | "unavailable" | "activating"
  >,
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
      // 組み立ての例外と不正な戻りの扱い。get と answer は失敗として返し、
      // カードが読み直し・押し直しをできるようにする。begin は閉じた結果のまま。
      portFailure: "close" | "report",
    ) =>
    async (raw: unknown): Promise<Result> => {
      let reached = false;
      try {
        if (!wiring || profileClosed(profileEgress)) return fallback;
        const request = parseRequest(raw);
        if (!request) return fallback;
        const { sender } = event;
        if (sender.isDestroyed()) return fallback;
        reached = true;
        const result = await invoke(wiring, {
          ...request,
          senderId: sender.id,
        });
        if (sender.isDestroyed() || profileClosed(profileEgress)) {
          return fallback;
        }
        const parsed = parseResult(result);
        if (parsed !== null) return parsed;
      } catch {
        // 組み立てを呼ぶ前の例外は閉じた結果のまま。
        if (!reached) return fallback;
      }
      // 待つ間に送り元が消えるか profile が閉じれば、失敗でも閉じた結果にする。
      if (
        portFailure === "report" &&
        !event.sender.isDestroyed() &&
        !profileClosed(profileEgress)
      ) {
        throw new Error(AGENT_APPROVAL_FAILED);
      }
      return fallback;
    };

  const shell: ShellCommandHandlers = {
    [AGENT_APPROVAL_BEGIN_COMMAND]: handler(
      parseAgentApprovalBeginRequest,
      parseAgentApprovalBeginResult,
      (port, input) => port.begin(input),
      { kind: "refused", reason: "unavailable" },
      "close",
    ),
    [AGENT_APPROVAL_ANSWER_COMMAND]: handler(
      parseAgentApprovalAnswerRequest,
      parseAgentApprovalAnswerResult,
      (port, input) => port.answer(input),
      "unknown",
      "report",
    ),
    [AGENT_APPROVAL_GET_COMMAND]: handler(
      parseAgentApprovalGetRequest,
      parseAgentApprovalGetResult,
      (port, input) => port.get(input),
      { kind: "unavailable" },
      "report",
    ),
  };
  return dispatchInvoke(cmd, args as CommandArgs, { backend: null, shell });
}
