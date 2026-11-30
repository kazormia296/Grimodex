import {
  scopeMemoryBackend,
  type NativeMemoryBackend,
  type ScopedMemoryBackend,
} from "./napiMemoryBackend.js";

/** Main's optional memory participant. Each SDK turn gets a revocable Native view. */
export class MemoryRuntimeOwner {
  private generation = 0;
  private closed = false;
  private switches = 0;
  private readonly pending = new Set<{ workspaceIsCurrent?: () => boolean }>();
  private drainingOldGeneration = false;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly backend: NativeMemoryBackend) {}

  get inFlight() {
    return this.pending.size;
  }

  get accepting() {
    return !this.closed && this.switches === 0 && !this.drainingOldGeneration;
  }

  async withTurn<T>(
    assertTurnLive: () => void,
    work: (backend: ScopedMemoryBackend, assertScope: () => void) => Promise<T>,
    workspaceIsCurrent?: () => boolean,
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
    const scoped = scopeMemoryBackend(this.backend, async (start) => {
      assertScope();
      const command = { workspaceIsCurrent };
      this.pending.add(command);
      try {
        const result = await start();
        assertScope();
        return result;
      } finally {
        this.pending.delete(command);
        if (this.pending.size === 0) {
          this.drainingOldGeneration = false;
          for (const resolve of this.waiters) resolve();
          this.waiters.clear();
        }
      }
    });
    try {
      const result = await work(scoped, assertScope);
      assertScope();
      return result;
    } finally {
      ended = true;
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
