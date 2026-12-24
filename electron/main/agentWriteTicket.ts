export interface AgentWriteTicket {
  readonly signal: AbortSignal;
  arm(deadlineAt: number): void;
  revoke(): "not-started" | "started";
  start(): () => void;
}

export interface AgentWriteCounter {
  open(): AgentWriteTicket;
  readonly running: number;
  whenIdle(timeoutMs: number): Promise<"idle" | "timeout">;
  closeAll(): void;
}

export function createAgentWriteCounter({
  now,
}: {
  now: () => number;
}): AgentWriteCounter {
  const pending = new Set<AbortController>();
  const waiters = new Set<() => void>();
  let closed = false;
  let running = 0;

  return {
    open() {
      const controller = new AbortController();
      if (closed) controller.abort();
      else pending.add(controller);
      let armed: { readonly deadlineAt: number } | undefined;
      let started = false;
      return {
        signal: controller.signal,
        arm(deadline) {
          armed = { deadlineAt: deadline };
        },
        revoke() {
          if (started) return "started";
          pending.delete(controller);
          controller.abort();
          return "not-started";
        },
        start() {
          if (
            closed ||
            controller.signal.aborted ||
            started ||
            (armed !== undefined &&
              (!Number.isFinite(armed.deadlineAt) || now() > armed.deadlineAt))
          ) {
            throw new Error("AGENT_WRITE_TICKET_UNAVAILABLE");
          }
          started = true;
          pending.delete(controller);
          running += 1;
          let finished = false;
          return () => {
            if (finished) return;
            finished = true;
            running -= 1;
            if (running === 0) {
              for (const idle of waiters) idle();
              waiters.clear();
            }
          };
        },
      };
    },
    get running() {
      return running;
    },
    whenIdle(timeoutMs) {
      if (running === 0) return Promise.resolve("idle");
      return new Promise((resolve) => {
        const idle = () => {
          clearTimeout(timer);
          resolve("idle");
        };
        const timer = setTimeout(() => {
          waiters.delete(idle);
          resolve("timeout");
        }, timeoutMs);
        waiters.add(idle);
      });
    },
    closeAll() {
      closed = true;
      for (const controller of pending) controller.abort();
      pending.clear();
    },
  };
}
