import {
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "@/../electron/shared/agentRunLifecycleWire";
import {
  AGENT_RUN_STOP_WORD_TABLE,
  type AgentRunStopWord,
} from "@/../electron/shared/agentRunStopReason";
import { isAgentRunNotifyStatus } from "@/lib/agentRunNotifyApi";
import type { AgentRunCut, CheckpointCounts } from "./agentRunCheckpointSend";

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
type AdoptedTurn = Scope &
  Pick<Turn, "chatSessionId" | "assistantMessageId"> & {
    mastra?: true;
  };

// 暫定の待ち上限。開始・保存に見える遅延を測ってから確定する。
const DEFAULT_WAIT_MS = { start: 2_000, terminal: 3_000 } as const;
const TERMINAL_RETRY_TTL_MS = 5 * 60_000;

type Deps = {
  enabled: boolean;
  notify(request: AgentRunNotifyRequest): Promise<Status | "error">;
  workspacePath(): string;
  waitMs?: { start: number; terminal: number };
};

export type TurnNotifier = {
  recorded(): boolean;
  checkpoint(cut: AgentRunCut, counts?: CheckpointCounts): void;
  finalizing(word: FinalizingWord): Promise<void>;
  finalized(): Promise<void>;
  closed(word: AgentRunStopWord): Promise<void>;
};

type PendingTerminal = {
  expiresAt: number;
  claimed: boolean;
  // 同じ回の終端を束ねる鍵。再送は回ごとに束ねる。
  turn: object;
  retry(): Promise<void>;
};

type Session = {
  tail?: Promise<void>;
  startTail?: Promise<void>;
  terminals: Set<PendingTerminal>;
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

// 回の中は作られた順に、回どうしは並列に再送する。通知は捨てず、待ちだけを区切る。
function retryByTurn(terminals: PendingTerminal[]): Promise<void> {
  const turns = new Map<object, PendingTerminal[]>();
  for (const terminal of terminals) {
    const turn = turns.get(terminal.turn);
    if (turn) turn.push(terminal);
    else turns.set(terminal.turn, [terminal]);
  }
  return Promise.all(
    [...turns.values()].map(async (turn) => {
      for (const terminal of turn) await terminal.retry();
    }),
  ).then(() => undefined);
}

export function createAgentRunNotifier({
  enabled,
  notify,
  workspacePath,
  waitMs = DEFAULT_WAIT_MS,
}: Deps) {
  const sessions = new Map<string, Session>();

  function forgetIdleSession(id: string, session: Session) {
    if (
      !session.tail &&
      session.terminals.size === 0 &&
      sessions.get(id) === session
    ) {
      sessions.delete(id);
    }
  }

  function expireTerminals() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      for (const terminal of session.terminals) {
        if (terminal.expiresAt <= now) session.terminals.delete(terminal);
      }
      forgetIdleSession(id, session);
    }
  }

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

  function queueSession<T>(
    chatSessionId: string,
    session: Session,
    event: Event | "checkpoint",
    run: () => Promise<T>,
    previousForTurn?: Promise<void>,
  ) {
    const previous = session.tail;
    const previousStart = session.startTail;
    const beforeStart = event === "start" ? [...session.terminals] : [];
    const task = Promise.resolve()
      .then(async () => {
        if (event === "start") {
          await previousStart;
          if (previous && previous !== previousStart) {
            await waitFor(previous, waitMs.start);
          }
          const retained = beforeStart.filter((terminal) =>
            session.terminals.has(terminal),
          );
          // Claim queued terminals before awaiting a retry so their initial queue jobs cannot overtake it.
          for (const terminal of retained) terminal.claimed = true;
          // 次の開始は、再送が済むか上限に達した後に送る。上限は件数によらず開始の待ちの二倍。
          if (retained.length > 0) {
            await waitFor(
              retryByTurn(retained).catch(() => undefined),
              2 * waitMs.start,
            );
          }
        } else {
          await previous;
          if (previousForTurn !== previous) await previousForTurn;
        }
        return run();
      })
      .catch(() => undefined);
    const tail = task.then(() => {
      if (session.startTail === tail) session.startTail = undefined;
      if (session.tail === tail) session.tail = undefined;
      forgetIdleSession(chatSessionId, session);
    });
    session.tail = tail;
    if (event === "start") session.startTail = tail;
    return task;
  }

  const notifier = {
    retryTerminals(chatSessionId: string) {
      if (!enabled) return;
      expireTerminals();
      const session = sessions.get(chatSessionId);
      if (!session?.terminals.size) return;
      // 各再送の待ちは transmit で区切り、最後の通知より先に開始しない。
      // 呼び手の待ちは、先行の待ち（開始の待ち一回分）と再送の上限（その二倍）の合計で止める。
      return waitFor(
        queueSession(chatSessionId, session, "start", noop),
        3 * waitMs.start,
      );
    },
    forTurn(turn: Turn | AdoptedTurn): TurnNotifier & {
      start(): Promise<void>;
      closeUnconfirmed(word?: AgentRunStopWord): Promise<void>;
    } {
      if (!enabled) {
        return {
          start: noop,
          recorded: () => false,
          checkpoint: () => {},
          finalizing: noop,
          finalized: noop,
          closed: noop,
          closeUnconfirmed: noop,
        };
      }
      expireTerminals();

      const { operationId, projectId, chatSessionId, assistantMessageId } =
        turn;
      const calls: Partial<Record<Event, Promise<void>>> = {};
      const turnKey: object = {};
      const adopted = "expectedWorkspacePath" in turn;
      let scope: Scope | undefined = adopted
        ? {
            operationId,
            projectId,
            expectedWorkspacePath: turn.expectedWorkspacePath,
          }
        : undefined;
      // Mastra は main で開始するため、採用した器からは開始を通知しない。
      const mastra = adopted && turn.mastra;
      let pendingFinalizing: PendingTerminal | undefined;
      let startResult: Status | undefined = adopted ? "recorded" : undefined;
      let finalizingSent = false;
      let ending = false;
      let stopped = false;
      let turnTail: Promise<void> | undefined;

      function getSession() {
        const session = sessions.get(chatSessionId) ?? {
          terminals: new Set<PendingTerminal>(),
        };
        sessions.set(chatSessionId, session);
        return session;
      }

      function queue<T>(
        session: Session,
        event: Event | "checkpoint",
        run: () => Promise<T>,
      ) {
        const task = queueSession(chatSessionId, session, event, run, turnTail);
        turnTail = session.tail;
        return task;
      }

      function terminal(fields: TerminalFields): Promise<void> {
        ending = true;
        expireTerminals();
        const { event } = fields;
        if (
          (!calls.start && !adopted) ||
          !scope ||
          (event === "finalized" && !calls.finalizing)
        ) {
          return noop();
        }
        if (calls[event]) return calls[event];
        const parsed = parseAgentRunNotifyRequest({ ...scope, ...fields });
        if (!parsed.ok) return (calls[event] = noop());

        const session = getSession();
        const request = parsed.value;
        let sent = false;
        const pending: PendingTerminal = {
          expiresAt: Date.now() + TERMINAL_RETRY_TTL_MS,
          claimed: false,
          turn: turnKey,
          retry: () => transmit(true),
        };

        async function transmit(replay: boolean) {
          await calls.start;
          if (replay ? !session.terminals.has(pending) : pending.claimed)
            return;
          if (
            stopped ||
            (mastra && replay && pending.expiresAt <= Date.now()) ||
            (event === "finalized" && !finalizingSent)
          ) {
            session.terminals.delete(pending);
            return;
          }
          const first = !sent;
          sent = true;
          if (event === "finalizing") finalizingSent = true;
          const actual = send(request).then((status) => {
            if (status !== undefined && !(mastra && status === "unrecorded")) {
              session.terminals.delete(pending);
              if (event === "finalized" && pendingFinalizing)
                session.terminals.delete(pendingFinalizing);
            }
            if (
              (first || mastra) &&
              event === "finalizing" &&
              (status === "interrupted" || (!mastra && status === "unrecorded"))
            ) {
              stopped = true;
            }
            forgetIdleSession(chatSessionId, session);
          });
          await waitFor(actual, replay ? waitMs.start : waitMs.terminal);
        }

        if (mastra && event === "finalizing") pendingFinalizing = pending;
        session.terminals.add(pending);
        return (calls[event] = waitFor(
          queue(session, event, () => transmit(false)),
          waitMs.terminal,
        ).then(() => undefined));
      }

      return {
        start() {
          if (!("userMessageId" in turn)) return noop();
          const {
            userMessageId,
            userMessage,
            w0,
            provider,
            model,
            endpointId,
          } = turn;
          expireTerminals();
          if (calls.start) {
            return !ending && turnTail && startResult === "recorded"
              ? waitFor(turnTail, waitMs.terminal)
              : calls.start;
          }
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
            userMessage,
            w0,
            assistantMessageId,
            ...(provider == null ? {} : { provider }),
            ...(model == null ? {} : { model }),
            ...(endpointId == null ? {} : { endpointId }),
          };
          return (calls.start = waitFor(
            queue(getSession(), "start", async () => {
              const parsed = parseAgentRunNotifyRequest(request);
              if (!parsed.ok) {
                stopped = true;
                return;
              }
              const status = await waitFor(send(parsed.value), waitMs.start);
              if (status !== undefined && status !== "recorded") stopped = true;
              return status;
            }),
            waitMs.start,
          ).then((status) => {
            startResult = status;
          }));
        },
        recorded: () => startResult === "recorded",
        checkpoint(cut, counts) {
          if (!scope || ending || stopped || startResult !== "recorded") return;
          const captured = scope;
          void queue(getSession(), "checkpoint", () =>
            waitFor(
              import("./agentRunCheckpointSend").then(
                ({ sendAgentRunCheckpoint }) =>
                  sendAgentRunCheckpoint(captured, cut, counts),
              ),
              waitMs.terminal,
            ),
          );
        },
        finalizing: (word) =>
          terminal({
            event: "finalizing",
            assistantMessageId,
            word,
          }),
        finalized: () => terminal({ event: "finalized" }),
        closed: (word) => terminal({ event: "closed", word }),
        closeUnconfirmed(word) {
          // 保存・放棄の出口で終端を送った回は、その経路に再送も任せる。
          if (
            !word ||
            AGENT_RUN_STOP_WORD_TABLE[word]?.kind !== "interrupt" ||
            startResult !== undefined ||
            calls.finalizing ||
            calls.closed
          ) {
            return noop();
          }
          return terminal({ event: "closed", word });
        },
      };
    },
    adopt: (turn: AdoptedTurn): TurnNotifier => notifier.forTurn(turn),
  };
  return notifier;
}
