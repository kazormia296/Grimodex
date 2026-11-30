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

function threadKey(scope: MemoryThreadScope) {
  return JSON.stringify([scope.workspaceId, scope.projectId, scope.threadId]);
}

/** Main's optional memory participant. Each SDK turn gets a revocable Native view. */
export class MemoryRuntimeOwner {
  private generation = 0;
  private closed = false;
  private switches = 0;
  private readonly pending = new Set<{ workspaceIsCurrent?: () => boolean }>();
  private readonly threadTurns = new Map<string, number>();
  private readonly clearing = new Set<string>();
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
    if (this.threadTurns.has(key) || this.clearing.has(key))
      throw new Error("MEMORY_ADMISSION_CLOSED");
    this.clearing.add(key);
    try {
      return await this.runNative(clear, workspaceIsCurrent);
    } finally {
      this.clearing.delete(key);
    }
  }

  private async runNative<T>(
    start: () => Promise<T>,
    workspaceIsCurrent?: () => boolean,
  ) {
    const command = { workspaceIsCurrent };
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
    thread?: MemoryThreadScope,
  ): Promise<T> {
    const generation = this.generation;
    let ended = false;
    const valid = () =>
      !ended && generation === this.generation && this.accepting;
    const assertScope = (error = "ADAPTER_CLOSED") => {
      if (!valid()) throw new Error(error);
      assertTurnLive();
      // A host callback can synchronously close or replace the workspace.
      if (!valid()) throw new Error(error);
    };
    assertScope("MEMORY_ADMISSION_CLOSED");
    const key = thread && threadKey(thread);
    if (key && this.clearing.has(key))
      throw new Error("MEMORY_ADMISSION_CLOSED");
    if (key) this.threadTurns.set(key, (this.threadTurns.get(key) ?? 0) + 1);
    let commands = 0;
    // A detached Native write may settle after the SDK has returned. The
    // conversation stays occupied until both the last command and SDK settle.
    const releaseTurnIfIdle = () => {
      if (!key || !ended || commands !== 0) return;
      const turns = this.threadTurns.get(key)!;
      if (turns === 1) this.threadTurns.delete(key);
      else this.threadTurns.set(key, turns - 1);
    };
    try {
      const scoped = scopeMemoryBackend(this.backend, async (start) => {
        assertScope();
        commands++;
        try {
          return await this.runNative(async () => {
            const result = await start();
            assertScope();
            return result;
          }, workspaceIsCurrent);
        } finally {
          commands--;
          releaseTurnIfIdle();
        }
      });
      const result = await work(scoped, assertScope);
      assertScope();
      return result;
    } finally {
      ended = true;
      releaseTurnIfIdle();
    }
  }

  private invalidateGeneration() {
    this.generation++;
    this.drainingOldGeneration = this.pending.size > 0;
  }

  observeWorkspaceChange() {
    // A call can outlive its turn (and the turn owner's attached-turn table).
    for (const command of this.pending) {
      if (command.workspaceIsCurrent?.() === false) {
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
