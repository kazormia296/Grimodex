import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
import type { AgentLoopCut } from "@/features/chat/agent/agentLoop";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import { createAgentRunNotifier, type TurnNotifier } from "./agentRunNotifier";
import type { CheckpointCounts, QuestionCut } from "./agentRunCheckpointSend";
import {
  terminalWordForAgentLoop,
  terminalWordForStop,
} from "./agentRunTerminalWord";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";
import type { PreparedChatContext } from "./chatContextPreparation";
import type { ChatTurnPreflightResult } from "./chatTurnPreflight";

type Notifier = ReturnType<typeof createAgentRunNotifier>;
type NotifierTurn = Extract<
  Parameters<Notifier["forTurn"]>[0],
  { userMessageId: string }
>;
type Overrides = Pick<NotifierTurn, "provider" | "model" | "endpointId">;
type ResolvedOverrides = {
  provider: string;
  resolvedEndpointId: string | null;
};
type Mentions = { mentionedSceneIds?: string[]; mentionedCodexIds?: string[] };
type Turn = Pick<NotifierTurn, "operationId" | "projectId"> & {
  agentPath: boolean;
  chatSessionId: string | null;
  workspacePath?: string;
  preflight: Pick<
    ChatTurnPreflightResult,
    "activeSceneId" | "effectiveSceneId" | "userMsg" | "assistantMsg"
  >;
  commandInstruction?: string;
};
export type StartAgentRun = (
  overrides?: Overrides,
  route?: ResolvedOverrides | null,
) => Promise<void>;

type TurnAgentRun = AgentRunTurnHooks & {
  captureMentions(options?: Mentions): Mentions;
  captureInjection(exposure: PreparedChatContext["injectionExposure"]): void;
  startFor(tokenBudget: number, maxToolCalls: number): StartAgentRun;
  checkpoint(cut: QuestionCut): void;
  checkpointFor(
    research: { callCount(): number },
    ui: { attempts(): number },
    tools: { irCounts(): CheckpointCounts[2] },
  ): (cut: AgentLoopCut) => void;
  terminalWordForLoop: typeof terminalWordForAgentLoop;
  abandoned(
    cause?: ChatStopCause,
    mastraReturned?: boolean,
  ): Promise<void> | undefined;
  closeUnconfirmed(cause?: ChatStopCause): Promise<void>;
};

const noop = async () => {};

export function createTurnAgentRunFactory(notify: typeof notifyAgentRun) {
  let startingWorkspacePath = "";
  const notifier = createAgentRunNotifier({
    enabled: true,
    notify,
    workspacePath: () => startingWorkspacePath,
  });
  const create = (turn: Turn): TurnAgentRun | undefined => {
    const { agentPath, chatSessionId, workspacePath, operationId, projectId } =
      turn;
    if (!agentPath || !chatSessionId || !workspacePath) return undefined;

    let hooks: ReturnType<typeof notifier.forTurn> | undefined;
    let mentions: Mentions | undefined;
    let injection: PreparedChatContext["injectionExposure"];
    return {
      captureMentions(options) {
        // 文脈準備と開始通知は同じ配列のスナップショットを参照する。
        mentions = {
          mentionedSceneIds: options?.mentionedSceneIds?.slice(),
          mentionedCodexIds: options?.mentionedCodexIds?.slice(),
        };
        return mentions;
      },
      captureInjection(exposure) {
        injection = exposure;
      },
      startFor(tokenBudget, maxToolCalls) {
        return (overrides, route) => {
          if (hooks) return hooks.start();
          const { userMsg, assistantMsg, activeSceneId, effectiveSceneId } =
            turn.preflight;
          const turnHooks = notifier.forTurn({
            operationId,
            projectId,
            chatSessionId,
            userMessageId: userMsg.id,
            assistantMessageId: assistantMsg.id,
            userMessage: userMsg.content,
            w0: {
              userCreatedAt: userMsg.createdAt,
              assistantCreatedAt: assistantMsg.createdAt,
              turn: {
                activeSceneId: activeSceneId || null,
                effectiveSceneId: effectiveSceneId || null,
                mentionedSceneIds: mentions?.mentionedSceneIds ?? [],
                mentionedCodexIds: mentions?.mentionedCodexIds ?? [],
                commandInstruction: turn.commandInstruction ?? null,
              },
              limits: {
                tokenBudget,
                maxToolCalls,
                maxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
              },
            },
            model: overrides?.model,
            provider: route?.provider ?? overrides?.provider,
            endpointId: route?.resolvedEndpointId ?? overrides?.endpointId,
          });
          hooks = turnHooks;
          // キューに並ぶ前に start() がワークスペースを同期的に捕捉する。
          let started: Promise<void>;
          startingWorkspacePath = workspacePath;
          try {
            started = turnHooks.start();
          } finally {
            startingWorkspacePath = "";
          }
          const exposure = injection;
          if (exposure) {
            void started.then(() =>
              turnHooks.checkpoint({ kind: "injection", ...exposure }),
            );
          }
          return started;
        };
      },
      recorded: () => hooks?.recorded() ?? false,
      checkpoint: (cut) => hooks?.checkpoint(cut),
      checkpointFor: (research, ui, tools) => (cut) =>
        hooks?.checkpoint(
          cut,
          cut.kind === "counters"
            ? [research.callCount(), ui.attempts(), tools.irCounts()]
            : undefined,
        ),
      finalizing: (word) => hooks?.finalizing(word) ?? noop(),
      finalized: () => hooks?.finalized() ?? noop(),
      closed: (word) => hooks?.closed(word) ?? noop(),
      terminalWordForLoop: terminalWordForAgentLoop,
      abandoned: (cause, mastraReturned) => {
        // Mastra の開始は main 側。保存に進まない回も切替前の束縛で閉じる。
        if (mastraReturned) {
          return notifier
            .adopt({
              mastra: true,
              operationId,
              projectId,
              chatSessionId,
              assistantMessageId: turn.preflight.assistantMsg.id,
              expectedWorkspacePath: workspacePath,
            })
            .closed("abandoned");
        }
        return hooks?.closed(
          terminalWordForStop(cause === "author_stop" ? undefined : cause),
        );
      },
      closeUnconfirmed: (cause) => hooks?.closeUnconfirmed(cause) ?? noop(),
    };
  };
  return Object.assign(create, {
    adopt: notifier.adopt,
    retryTerminals: notifier.retryTerminals,
  });
}

let forProductionTurn: ReturnType<typeof createTurnAgentRunFactory> | undefined;

export function createTurnAgentRun(turn: Turn): TurnAgentRun | undefined {
  if (!AGENT_RUN_NOTIFY_ENABLED) return undefined;
  forProductionTurn ??= createTurnAgentRunFactory(notifyAgentRun);
  return forProductionTurn(turn);
}

export { AGENT_RUN_NOTIFY_ENABLED };

export function retryTurnTerminals(chatSessionId: string) {
  return forProductionTurn?.retryTerminals(chatSessionId);
}

export function adoptTurnAgentRun(
  turn: Parameters<Notifier["adopt"]>[0],
): TurnNotifier {
  forProductionTurn ??= createTurnAgentRunFactory(notifyAgentRun);
  return forProductionTurn.adopt(turn);
}

/** Mastra の回の終わりの語。停止した回は旧経路と同じ停止の原因の語、それ以外は完了。 */
export function mastraStopWord(
  stopped: boolean,
  control: { readonly stopCause?: ChatStopCause },
) {
  return stopped ? terminalWordForStop(control.stopCause) : "completed";
}
