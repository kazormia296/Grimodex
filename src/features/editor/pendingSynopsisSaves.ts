import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";

const DEFAULT_SAVE_DELAY_MS = 1000;
const MAX_DRAIN_ROUNDS = 50;
/** 狙いの欄の待ちの鍵の頭。ほかの鍵は、どれもあらすじの欄。 */
export const INTENT_SAVE_KEY = "custom-inline-synopsis";

export type PendingSynopsisSaveOwner = symbol;

interface PendingSynopsisSave {
  owner: PendingSynopsisSaveOwner;
  value: string;
  persist: (value: string) => Promise<void>;
  onError?: (error: unknown) => void;
  isOpen?: () => boolean;
  cancelled: boolean;
}

interface FailedSynopsisSave {
  request: PendingSynopsisSave;
  error: unknown;
}

interface SynopsisSaveSlot {
  key: string;
  pending: PendingSynopsisSave | null;
  failed: FailedSynopsisSave | null;
  timer: ReturnType<typeof setTimeout> | null;
  running: Promise<void> | null;
  runningRequest: PendingSynopsisSave | null;
}

const slotsByKey = new Map<string, SynopsisSaveSlot>();
/** 閉じた欄で保存できず、選ばれるまで書かない入力。全体の書き終えは、これがある間は失敗する。 */
let heldDrafts: readonly { key: string; value: string }[] = [];
let draftGeneration = 0;
const changeListeners = new Set<() => void>();

function notifyChange(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {
      // An observer must never disturb persistence.
    }
  }
}

/**
 * Read-only probe: does a node still have a synopsis edit that is scheduled,
 * running or retained after a failure (that is, not yet saved)? It starts and
 * flushes nothing.
 */
export function hasPendingSynopsisSaveForNode(nodeId: string): boolean {
  return slotsOfNode(nodeId).some(
    (slot) => slot.pending || slot.failed || slot.timer || slot.running,
  );
}

/** 上と同じ判定を、画面に開いている欄だけで行う。閉じた欄に残る失敗は数えない。 */
export function hasUnsavedOpenSynopsisForNode(nodeId: string): boolean {
  return slotsOfNode(nodeId).some((slot) =>
    [slot.pending, slot.failed?.request, slot.runningRequest].some(
      (request) => request && (request.isOpen?.() ?? true),
    ),
  );
}

/** 1 つの項目のあらすじと狙いを、どの欄で打った分も書き終える。 */
export async function flushPendingSynopsisSavesForNode(
  nodeId: string,
): Promise<void> {
  const results = await Promise.allSettled(
    slotsOfNode(nodeId).map((slot) => flushPendingSynopsisSave(slot.key)),
  );
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}

/**
 * 閉じた欄に残る失敗を、選ばれるまで書かない入力として持つ。後の書き終えで、
 * 入れ直した項目や、後から書いた値（`written`）を知らせ無しに置き換えないため。
 * `written` と同じ文は、もう書けているので持たない。
 */
export function holdClosedSynopsisFailures(
  nodeId: string,
  field?: "synopsis" | "intent",
  written?: string,
): void {
  const matches = (key: string) => {
    const [kind, id] = key.split("\u0000");
    const isIntent = kind === INTENT_SAVE_KEY;
    return id === nodeId && (!field || isIntent === (field === "intent"));
  };
  for (const slot of [...slotsByKey.values()]) {
    if (matches(slot.key)) holdClosedFailure(slot);
  }
  const kept = heldDrafts.filter(
    (draft) => draft.value !== written || !matches(draft.key),
  );
  if (kept.length === heldDrafts.length) return;
  draftGeneration++;
  heldDrafts = kept;
  notifyChange();
}

function holdClosedFailure(slot: SynopsisSaveSlot): void {
  const request = slot.failed?.request;
  if (!request || (request.isOpen?.() ?? true)) return;
  draftGeneration++;
  slot.failed = null;
  heldDrafts = [...heldDrafts, { key: slot.key, value: request.value }];
  cleanupSlotIfIdle(slot);
  notifyChange();
}

/** 走っている途中の保存が終わるのを待ってから、閉じた欄に残る失敗を持つ。 */
export async function settleAndHoldClosedSynopses(
  nodeId: string,
): Promise<void> {
  for (;;) {
    const running = slotsOfNode(nodeId).flatMap((slot) => slot.running ?? []);
    if (running.length === 0) break;
    await Promise.allSettled(running);
  }
  holdClosedSynopsisFailures(nodeId);
}

function slotsOfNode(nodeId: string): SynopsisSaveSlot[] {
  return [...slotsByKey.values()].filter(
    (slot) => slot.key.split("\u0000").at(-1) === nodeId,
  );
}

/** Observes every change of the pending state. Returns the unsubscribe. */
export function subscribePendingSynopsisSaves(
  listener: () => void,
): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function getSlot(key: string): SynopsisSaveSlot {
  let slot = slotsByKey.get(key);
  if (!slot) {
    slot = {
      key,
      pending: null,
      failed: null,
      timer: null,
      running: null,
      runningRequest: null,
    };
    slotsByKey.set(key, slot);
  }
  return slot;
}

function cleanupSlotIfIdle(slot: SynopsisSaveSlot): void {
  if (slot.pending || slot.failed || slot.timer || slot.running) return;
  if (slotsByKey.get(slot.key) === slot) slotsByKey.delete(slot.key);
}

function reportFailure(request: PendingSynopsisSave, error: unknown): void {
  try {
    request.onError?.(error);
  } catch {
    // Persistence remains the authoritative failure. UI reporting is best-effort.
  }
}

function executeSave(request: PendingSynopsisSave): Promise<void> {
  try {
    return Promise.resolve(request.persist(request.value));
  } catch (error) {
    return Promise.reject(error);
  }
}

function startSlot(slot: SynopsisSaveSlot): Promise<void> {
  if (slot.running) return slot.running;

  const request = slot.pending;
  if (!request) return Promise.resolve();

  slot.pending = null;
  if (slot.timer) {
    clearTimeout(slot.timer);
    slot.timer = null;
  }
  slot.runningRequest = request;

  const execution = executeSave(request);
  const tracked = execution
    .then(() => {
      // A change that repeats the value already committed while this request
      // was in flight needs no second write.
      if (slot.pending?.value === request.value) {
        slot.pending = null;
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
        }
      }
      slot.failed = null;
    })
    .catch((error: unknown): never => {
      // A superseding edit is the value strict quiescence must protect. An
      // older failed attempt must neither veto nor overwrite that latest edit.
      if (!request.cancelled && slot.pending === null) {
        slot.failed = { request, error };
        reportFailure(request, error);
      }
      throw error;
    })
    .finally(() => {
      if (slot.running === tracked) slot.running = null;
      if (slot.runningRequest === request) slot.runningRequest = null;

      // If the latest value reached its deadline while a predecessor was
      // running, continue the per-node chain immediately.
      if (slot.pending && slot.timer === null) {
        void startSlot(slot).catch(() => {});
      } else {
        cleanupSlotIfIdle(slot);
      }
      notifyChange();
    });
  slot.running = tracked;
  return tracked;
}

export function schedulePendingSynopsisSave(options: {
  key: string;
  owner: PendingSynopsisSaveOwner;
  value: string;
  persist: (value: string) => Promise<void>;
  onError?: (error: unknown) => void;
  /** 打った欄がまだ画面にあるか。渡さなければ、ある物として扱う。 */
  isOpen?: () => boolean;
  delayMs?: number;
}): void {
  // A failure left by a closed field was not on screen while this value was typed.
  const previous = slotsByKey.get(options.key);
  if (previous) holdClosedFailure(previous);
  const slot = getSlot(options.key);
  if (slot.timer) clearTimeout(slot.timer);

  // A new authoritative value supersedes any retained failure.
  draftGeneration++;
  slot.failed = null;
  slot.pending = {
    owner: options.owner,
    value: options.value,
    persist: options.persist,
    onError: options.onError,
    isOpen: options.isOpen,
    cancelled: false,
  };
  slot.timer = setTimeout(() => {
    slot.timer = null;
    void startSlot(slot).catch(() => {});
  }, options.delayMs ?? DEFAULT_SAVE_DELAY_MS);
  notifyChange();
}

/**
 * Cancel only the edit owned by one mounted editor. A newer edit for the same
 * node may already belong to another virtualized surface and must survive.
 */
export function cancelPendingSynopsisSave(
  key: string,
  owner: PendingSynopsisSaveOwner,
): void {
  const slot = slotsByKey.get(key);
  if (!slot) return;

  if (slot.pending?.owner === owner) {
    draftGeneration++;
    slot.pending.cancelled = true;
    slot.pending = null;
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }
  if (slot.failed?.request.owner === owner) {
    draftGeneration++;
    slot.failed.request.cancelled = true;
    slot.failed = null;
  }
  if (slot.runningRequest?.owner === owner && !slot.runningRequest.cancelled) {
    draftGeneration++;
    slot.runningRequest.cancelled = true;
  }
  cleanupSlotIfIdle(slot);
  notifyChange();
}

function retryRetainedFailure(slot: SynopsisSaveSlot): void {
  if (slot.pending || slot.running || !slot.failed) return;
  slot.pending = slot.failed.request;
  slot.failed = null;
}

async function drainSynopsisSaveSlots(key?: string): Promise<void> {
  const initialSlots =
    key === undefined
      ? [...slotsByKey.values()]
      : [slotsByKey.get(key)].filter(
          (slot): slot is SynopsisSaveSlot => slot !== undefined,
        );
  for (const slot of initialSlots) retryRetainedFailure(slot);

  for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
    const slots =
      key === undefined
        ? [...slotsByKey.values()]
        : [slotsByKey.get(key)].filter(
            (slot): slot is SynopsisSaveSlot => slot !== undefined,
          );
    if (slots.length === 0) return;

    for (const slot of slots) {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
    }

    const running = [...new Set(slots.map(startSlot))];
    await Promise.allSettled(running);

    const currentSlots =
      key === undefined
        ? [...slotsByKey.values()]
        : [slotsByKey.get(key)].filter(
            (slot): slot is SynopsisSaveSlot => slot !== undefined,
          );
    if (
      currentSlots.some(
        (slot) => slot.pending !== null || slot.running !== null,
      )
    ) {
      continue;
    }

    const failures = currentSlots.flatMap((slot) =>
      slot.failed ? [slot.failed.error] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        failures.length === 1 && failures[0] instanceof Error
          ? failures[0].message
          : "One or more synopsis saves failed",
      );
    }
    return;
  }

  throw new Error(
    `Synopsis saves did not reach quiescence after ${MAX_DRAIN_ROUNDS} rounds`,
  );
}

export function flushPendingSynopsisSave(key: string): Promise<void> {
  return drainSynopsisSaveSlots(key);
}

export async function flushPendingSynopsisSaves(): Promise<void> {
  await drainSynopsisSaveSlots();
  if (heldDrafts.length > 0) {
    throw new Error("A synopsis that could not be saved is still kept");
  }
}

function discardPendingSynopsisSaves(): void {
  if (slotsByKey.size || heldDrafts.length) draftGeneration++;
  heldDrafts = [];
  for (const slot of slotsByKey.values()) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    if (slot.pending) slot.pending.cancelled = true;
    if (slot.failed) slot.failed.request.cancelled = true;
    if (slot.runningRequest) slot.runningRequest.cancelled = true;
    slot.pending = null;
    slot.failed = null;
    cleanupSlotIfIdle(slot);
  }
  notifyChange();
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("inline-synopsis-saves"),
  stage: "scoped-mutations",
  flush: flushPendingSynopsisSaves,
  discard: discardPendingSynopsisSaves,
  generation: () => draftGeneration,
  recovery: () =>
    [
      ...heldDrafts,
      ...[...slotsByKey.values()].flatMap((slot) => {
        const request = slot.pending ?? slot.failed?.request;
        if (!request || request.cancelled) return [];
        return [{ key: slot.key, value: request.value }];
      }),
    ].map(({ key, value }) => ({
      kind: "inline-synopsis",
      documentKey: key,
      value,
    })),
});

export function _resetPendingSynopsisSavesForTests(): void {
  for (const slot of slotsByKey.values()) {
    if (slot.timer) clearTimeout(slot.timer);
    if (slot.pending) slot.pending.cancelled = true;
    if (slot.failed) slot.failed.request.cancelled = true;
    if (slot.runningRequest) slot.runningRequest.cancelled = true;
  }
  slotsByKey.clear();
  heldDrafts = [];
}
