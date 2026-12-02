import {
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "@/../electron/shared/agentRunLifecycleWire";
import type { AgentRunStopWord } from "@/../electron/shared/agentRunStopReason";
import { isAgentRunNotifyStatus } from "@/lib/agentRunNotifyApi";

type StartRequest = Extract<AgentRunNotifyRequest, { event: "start" }>;
type FinalizingWord = Extract<
  AgentRunNotifyRequest,
  { event: "finalizing" }
>["word"];
type Turn = Omit<StartRequest, "event" | "expectedWorkspacePath">;
type Status = AgentRunNotifyResponse["status"];
type Event = AgentRunNotifyRequest["event"];
type Scope = Pick<
  StartRequest,
  "operationId" | "projectId" | "expectedWorkspacePath"
>;
type TerminalEvent = Exclude<Event, "start">;
type TerminalFields = {
  [Kind in TerminalEvent]: Omit<
    Extract<AgentRunNotifyRequest, { event: Kind }>,
    keyof Scope
  >;
}[TerminalEvent];

// 暫定の待ち上限。開始・保存に見える遅延を測ってから確定する。
const DEFAULT_WAIT_MS = { start: 2_000, terminal: 3_000 } as const;

type Deps = {
  enabled: boolean;
  notify(request: AgentRunNotifyRequest): Promise<Status | "error">;
  workspacePath(): string;
  waitMs?: { start: number; terminal: number };
};

export type TurnNotifier = {
  start(): Promise<void>;
  recorded(): boolean;
  finalizing(word: FinalizingWord): Promise<void>;
  finalized(): Promise<void>;
  closed(word: AgentRunStopWord): Promise<void>;
};

type Session = {
  tail?: Promise<void>;
  retries: Set<() => Promise<void>>;
};

const noop = async () => {};

async function waitFor<T>(
  task: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, ms, undefined);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createAgentRunNotifier({
  enabled,
  notify,
  workspacePath,
  waitMs = DEFAULT_WAIT_MS,
}: Deps) {
  const sessions = new Map<string, Session>();

  async function send(
    request: AgentRunNotifyRequest,
  ): Promise<Status | undefined> {
    try {
      const status = await notify(request);
      if (isAgentRunNotifyStatus(status)) return status;
    } catch {
      // An unknown outcome still allows the terminal notifications to run.
    }
  }

  return {
    forTurn(turn: Turn): TurnNotifier {
      if (!enabled) {
        return {
          start: noop,
          recorded: () => false,
          finalizing: noop,
          finalized: noop,
          closed: noop,
        };
      }

      const {
        operationId,
        projectId,
        chatSessionId,
        userMessageId,
        assistantMessageId,
        provider,
        model,
        endpointId,
      } = turn;
      const calls: Partial<Record<Event, Promise<void>>> = {};
      let scope: Scope | undefined;
      let startResult: Status | undefined;
      let finalizingSent = false;
      let stopped = false;
      let turnTail: Promise<void> | undefined;

      function forgetIdleSession(session: Session) {
        if (
          !session.tail &&
          session.retries.size === 0 &&
          sessions.get(chatSessionId) === session
        ) {
          sessions.delete(chatSessionId);
        }
      }

      function queue<T>(event: Event, run: (session: Session) => Promise<T>) {
        const session = sessions.get(chatSessionId) ?? {
          retries: new Set<() => Promise<void>>(),
        };
        sessions.set(chatSessionId, session);
        const previous = session.tail;
        const previousForTurn = turnTail;
        const task = Promise.resolve()
          .then(async () => {
            if (event === "start") {
              if (previous) await waitFor(previous, waitMs.start);
              for (const retry of [...session.retries]) {
                if (session.retries.delete(retry)) await retry();
              }
            } else {
              await previous;
              if (previousForTurn !== previous) await previousForTurn;
            }
            return run(session);
          })
          .catch(() => undefined);
        const tail = task.then(() => {
          if (session.tail === tail) session.tail = undefined;
          forgetIdleSession(session);
        });
        session.tail = turnTail = tail;
        return task;
      }

      function terminal(fields: TerminalFields): Promise<void> {
        const { event } = fields;
        if (
          !calls.start ||
          !scope ||
          (event === "finalized" && !calls.finalizing)
        ) {
          return noop();
        }
        const request = { ...scope, ...fields };
        return (calls[event] ??= waitFor(
          queue(event, async (session) => {
            await calls.start;
            if (stopped || (event === "finalized" && !finalizingSent)) return;
            const parsed = parseAgentRunNotifyRequest(request);
            if (!parsed.ok) return;

            async function transmit(ms: number, value: AgentRunNotifyRequest) {
              const actual = send(value).then((status) => {
                if (status !== undefined) session.retries.delete(retry);
                if (
                  event === "finalizing" &&
                  (status === "interrupted" || status === "unrecorded")
                ) {
                  stopped = true;
                }
                forgetIdleSession(session);
              });
              await waitFor(actual, ms);
            }

            const retry = () =>
              stopped ? noop() : transmit(waitMs.start, parsed.value);

            // Keep an in-flight terminal eligible if the next start exhausts its wait.
            session.retries.add(retry);
            if (event === "finalizing") finalizingSent = true;
            await transmit(waitMs.terminal, parsed.value);
          }),
          waitMs.terminal,
        ).then(() => undefined));
      }

      return {
        start() {
          if (calls.start) return calls.start;
          try {
            scope = {
              operationId,
              projectId,
              expectedWorkspacePath: workspacePath(),
            };
          } catch {
            return (calls.start = noop());
          }
          const request: StartRequest = {
            ...scope,
            event: "start",
            chatSessionId,
            userMessageId,
            assistantMessageId,
            ...(provider == null ? {} : { provider }),
            ...(model == null ? {} : { model }),
            ...(endpointId == null ? {} : { endpointId }),
          };
          return (calls.start = waitFor(
            queue("start", async () => {
              const parsed = parseAgentRunNotifyRequest(request);
              if (!parsed.ok) {
                stopped = true;
                return;
              }
              return waitFor(send(parsed.value), waitMs.start);
            }),
            waitMs.start,
          ).then((status) => {
            startResult = status;
            if (status !== undefined && status !== "recorded") stopped = true;
          }));
        },
        recorded: () => startResult === "recorded",
        finalizing: (word) =>
          terminal({
            event: "finalizing",
            assistantMessageId,
            word,
          }),
        finalized: () => terminal({ event: "finalized" }),
        closed: (word) => terminal({ event: "closed", word }),
      };
    },
  };
}
