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
import type { AgentRunCheckpointResponse } from "@/../electron/shared/agentRunCheckpointWire";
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
  checkpoint(
    cut: AgentRunCut,
    counts?: CheckpointCounts,
  ): Promise<AgentRunCheckpointResponse["status"] | undefined>;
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

// 再送の一回。その回が受け持つ保留は、進行中の間は別の回で重ねて再送しない。
type Round = {
  terms: Set<PendingTerminal>;
  // 回ごと（同じ回の鍵ごと）の再送の完了。後続の回は、同じ回の分だけを待つ。
  turns: Map<object, Promise<void>>;
  done: Promise<void>;
};

type Session = {
  tail?: Promise<void>;
  startTail?: Promise<void>;
  rounds: Set<Round>;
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
      !session.startTail &&
      session.terminals.size === 0 &&
      sessions.get(id) === session
    ) {
      sessions.delete(id);
    }
  }

  // 進行中の回が受け持つ保留を除き、いま保留の新しい分だけを返す。
  function freshTerminals(
    session: Session,
    terminals: Iterable<PendingTerminal>,
  ) {
    const covered = new Set<PendingTerminal>();
    for (const round of session.rounds) {
      for (const terminal of round.terms) covered.add(terminal);
    }
    return [...terminals].filter(
      (terminal) => session.terminals.has(terminal) && !covered.has(terminal),
    );
  }

  // 新しい回を始める。先行の送信は一回分だけ待ち、回の中は作られた順、回どうしは並列に再送する。
  function openRound(
    session: Session,
    fresh: PendingTerminal[],
    previous?: Promise<void>,
  ): Round {
    // 回が受け持つ保留は、積み残しの初回送信に飛ばさせる。
    for (const terminal of fresh) terminal.claimed = true;
    // 回の中は作られた順（同じ回の鍵ごとに直列）、回どうしは並列に再送する。
    const groups = new Map<object, PendingTerminal[]>();
    for (const terminal of fresh) {
      const group = groups.get(terminal.turn);
      if (group) group.push(terminal);
      else groups.set(terminal.turn, [terminal]);
    }
    const turns = new Map<object, Promise<void>>();
    for (const [key, group] of groups) {
      // 同じ回（鍵）の先行の再送が返るまで、その回の終端だけを待つ。別の回は待たない。
      const priors = [...session.rounds]
        .map((other) => other.turns.get(key))
        .filter((prior): prior is Promise<void> => prior !== undefined);
      turns.set(
        key,
        (async () => {
          if (previous) await waitFor(previous, waitMs.start);
          if (priors.length > 0) await Promise.all(priors);
          for (const terminal of group) await terminal.retry();
        })().catch(() => undefined),
      );
    }
    const round: Round = {
      terms: new Set(fresh),
      turns,
      done: Promise.all(turns.values()).then(() => {
        session.rounds.delete(round);
      }),
    };
    session.rounds.add(round);
    return round;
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
    // 開始を積んだ時点で進行中の回が受け持っていた保留は、この開始では再送し直さない。
    const ownedAtQueue = new Set<PendingTerminal>();
    if (event === "start") {
      for (const round of session.rounds) {
        for (const terminal of round.terms) ownedAtQueue.add(terminal);
      }
    }
    const task = Promise.resolve()
      .then(async () => {
        if (event === "start") {
          await previousStart;
          if (previous && previous !== previousStart) {
            await waitFor(previous, waitMs.start);
          }
          // 次の開始は、自分の保留を受け持つ再送の回が済むか上限に達した後に送る。上限は件数によらず開始の待ちの二倍。
          const before = new Set(beforeStart);
          const awaited = [...session.rounds]
            .filter((round) =>
              [...round.terms].some((terminal) => before.has(terminal)),
            )
            .map((round) => round.done);
          const fresh = freshTerminals(session, beforeStart).filter(
            (terminal) => !ownedAtQueue.has(terminal),
          );
          if (fresh.length > 0) awaited.push(openRound(session, fresh).done);
          if (awaited.length > 0) {
            await waitFor(Promise.all(awaited), 2 * waitMs.start);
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
      // 進行中の回の終わりは共有して待つ。回が受け持たない新しい保留だけを、新しい回で再送する。
      const fresh = freshTerminals(session, session.terminals);
      const waits = [...session.rounds].map((round) => round.done);
      if (fresh.length > 0) {
        const previous = session.tail;
        waits.push(openRound(session, fresh, previous).done);
        const all = Promise.all(waits).then(() => undefined);
        // 開始の鎖（startTail）には入れない。開始は自分の保留を受け持つ回を、上限つきで別に待つ。
        const tail: Promise<void> = all.then(() => {
          if (session.tail === tail) session.tail = undefined;
          forgetIdleSession(chatSessionId, session);
        });
        session.tail = tail;
      }
      // 呼び手の待ちは三単位で止める（先行の一単位と、回の二単位）。
      return waitFor(Promise.all(waits), 3 * waitMs.start);
    },
    forTurn(turn: Turn | AdoptedTurn): TurnNotifier & {
      start(): Promise<void>;
      closeUnconfirmed(word?: AgentRunStopWord): Promise<void>;
    } {
      if (!enabled) {
        return {
          start: noop,
          recorded: () => false,
          checkpoint: async () => undefined,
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
      // この回の開始の送信の完了。再送は、同じ回の開始が送られた後に送る。
      let startTask: Promise<unknown> | undefined;

      function getSession() {
        const session: Session = sessions.get(chatSessionId) ?? {
          rounds: new Set<Round>(),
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
          // 再送は、同じ回の開始の処理が終わってから送る。呼び手の待ちとは別に、処理そのものを待つ。
          if (replay) await startTask;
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
          const started = queue(getSession(), "start", async () => {
            const parsed = parseAgentRunNotifyRequest(request);
            if (!parsed.ok) {
              stopped = true;
              return;
            }
            const status = await waitFor(send(parsed.value), waitMs.start);
            if (status !== undefined && status !== "recorded") stopped = true;
            return status;
          });
          startTask = started;
          return (calls.start = waitFor(started, waitMs.start).then(
            (status) => {
              startResult = status;
            },
          ));
        },
        recorded: () => startResult === "recorded",
        async checkpoint(cut, counts) {
          if (!scope || ending || stopped || startResult !== "recorded") return;
          const captured = scope;
          return queue(getSession(), "checkpoint", async () => {
            // 再開の注入が読込待ちで時間切れになっても、closed の後から発行しない。
            let expired = false;
            try {
              return await waitFor(
                import("./agentRunCheckpointSend").then(
                  ({ sendAgentRunCheckpoint }) => {
                    if (adopted && cut.kind === "injection" && expired) return;
                    return sendAgentRunCheckpoint(captured, cut, counts);
                  },
                ),
                waitMs.terminal,
              );
            } finally {
              expired = true;
            }
          });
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
