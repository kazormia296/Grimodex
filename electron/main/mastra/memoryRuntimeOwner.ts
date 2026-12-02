import {
  scopeMemoryBackend,
  type NativeMemoryBackend,
  type ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

export interface MemoryThreadScope {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly threadId: string;
}

interface MemoryActivity {
  readonly clearing?: true;
  readonly threadKey?: string;
  readonly workspaceIsCurrent?: () => boolean;
}

function threadKey(scope: MemoryThreadScope) {
  return JSON.stringify([scope.workspaceId, scope.projectId, scope.threadId]);
}

/** Main's optional memory participant. Each SDK turn gets a revocable Native view. */
export class MemoryRuntimeOwner {
  private generation = 0;
  private closed = false;
  private switches = 0;
  private readonly pending = new Set<MemoryActivity>();
  private readonly currentTurns = new Set<MemoryActivity>();
  private drainingOldGeneration = false;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly backend: NativeMemoryBackend) {}

  get inFlight() {
    return this.pending.size;
  }

  get accepting() {
    return !this.closed && this.switches === 0 && !this.drainingOldGeneration;
  }

  /** Only a manual clear is exclusive. Multiple memory turns keep their existing admission. */
  async withObservationClear(
    scope: MemoryThreadScope,
    workspaceIsCurrent: () => boolean,
    clear: () => Promise<string>,
  ): Promise<string> {
    const generation = this.generation;
    if (
      !workspaceIsCurrent() ||
      !this.accepting ||
      generation !== this.generation
    )
      throw new Error("MEMORY_ADMISSION_CLOSED");
    const key = threadKey(scope);
    for (const work of this.memoryActivity()) {
      if (work.threadKey === key) throw new Error("MEMORY_ADMISSION_CLOSED");
    }
    return this.runNative(clear, {
      clearing: true,
      threadKey: key,
      workspaceIsCurrent,
    });
  }

  private *memoryActivity() {
    yield* this.currentTurns;
    yield* this.pending;
  }

  private async runNative<T>(start: () => Promise<T>, source: MemoryActivity) {
    // Each Native invocation remains distinct, including concurrent calls from one turn.
    const command = { ...source };
    this.pending.add(command);
    try {
      return await start();
    } finally {
      this.pending.delete(command);
      if (this.pending.size === 0) {
        this.drainingOldGeneration = false;
        for (const resolve of this.waiters) resolve();
        this.waiters.clear();
      }
    }
  }

  async withTurn<T>(
    assertTurnLive: () => void,
    work: (backend: ScopedMemoryBackend, assertScope: () => void) => Promise<T>,
    workspaceIsCurrent?: () => boolean,
    thread?: MemoryThreadScope & { readonly signal?: AbortSignal },
  ): Promise<T> {
    const generation = this.generation;
    let ended = false;
    const valid = () =>
      !ended &&
      !thread?.signal?.aborted &&
      generation === this.generation &&
      this.accepting;
    const assertScope = (error = "ADAPTER_CLOSED") => {
      if (!valid()) throw new Error(error);
      assertTurnLive();
      // A host callback can synchronously close or replace the workspace.
      if (!valid()) throw new Error(error);
    };
    assertScope("MEMORY_ADMISSION_CLOSED");
    const key = thread && threadKey(thread);
    if (key) {
      for (const command of this.pending) {
        if (command.clearing && command.threadKey === key)
          throw new Error("MEMORY_ADMISSION_CLOSED");
      }
    }
    const turn = { threadKey: key, workspaceIsCurrent };
    this.currentTurns.add(turn);
    const forgetTurn = () => {
      this.currentTurns.delete(turn);
    };
    thread?.signal?.addEventListener("abort", forgetTurn, { once: true });
    try {
      const scoped = scopeMemoryBackend(this.backend, async (start) => {
        assertScope();
        return this.runNative(async () => {
          const result = await start();
          assertScope();
          return result;
        }, turn);
      });
      const result = await work(scoped, assertScope);
      assertScope();
      return result;
    } finally {
      ended = true;
      thread?.signal?.removeEventListener("abort", forgetTurn);
      forgetTurn();
    }
  }

  private invalidateGeneration() {
    this.generation++;
    // Revoked adapters cannot start another Native call. Calls they already
    // issued remain in pending until Native actually settles.
    this.currentTurns.clear();
    this.drainingOldGeneration = this.pending.size > 0;
  }

  observeWorkspaceChange() {
    for (const work of this.memoryActivity()) {
      if (work.workspaceIsCurrent?.() === false) {
        this.invalidateGeneration();
        return;
      }
    }
  }

  beginSwitch(): () => void {
    this.switches++;
    this.invalidateGeneration();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.switches--;
    };
  }

  close() {
    this.closed = true;
    this.invalidateGeneration();
  }

  /** Releasing the bounded wait does not release any Native handle or open admission. */
  waitForIdle() {
    let release = () => {};
    const settled = new Promise<void>((resolve) => {
      if (this.pending.size === 0) return resolve();
      this.waiters.add(resolve);
      release = () => {
        this.waiters.delete(resolve);
        resolve();
      };
    });
    return { settled, release };
  }
}
