import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { isVersionConflictError } from "@/lib/versionConflict";

const DEFAULT_SAVE_DELAY_MS = 1000;
const MAX_DRAIN_ROUNDS = 50;
/** 狙いの欄の待ちの鍵の頭。ほかの鍵は、どれもあらすじの欄。 */
export const INTENT_SAVE_KEY = "custom-inline-synopsis";

/** どの画面の欄でも、同じ項目の同じ欄なら同じ鍵。 */
export function synopsisSaveKey(
  nodeId: string,
  field: "synopsis" | "intent" = "synopsis",
): string {
  return [field === "intent" ? INTENT_SAVE_KEY : "tree-synopsis", nodeId].join(
    "\u0000",
  );
}

export type PendingSynopsisSaveOwner = symbol;

/**
 * 行が無くて書けなかった時は false。`expected` がある時は、項目の値がそれと違えば、
 * 書かずに版の食い違いとして失敗する。
 */
export type SaveSynopsis = (
  text: string,
  options?: { expected: string | null },
) => Promise<boolean | void>;

/** 場面の行が無く、何も書けなかった。画面の値が同じ文でも、保存済みではない。 */
export class SynopsisRowMissingError extends Error {
  constructor() {
    super("There is no row to save");
    this.name = "SynopsisRowMissingError";
  }
}

type PersistSynopsis = (...args: Parameters<SaveSynopsis>) => Promise<void>;

interface PendingSynopsisSave {
  owner: PendingSynopsisSaveOwner;
  /** 打った順。 */
  order: number;
  value: string;
  persist: PersistSynopsis;
  onError?: (error: unknown) => void;
  isOpen?: () => boolean;
  /** 打ち始めた時に項目にあった値。同じ欄の前の入力を書けた後は、その値。 */
  base?: string | null;
  /** 打つ前に欄に見せていた、前の欄でまだ書けていない入力。 */
  shown?: string;
  /** この入力が替えた、別の欄でまだ書けていない入力。取り消せば元の待ちに入る。 */
  replaced?: PendingSynopsisSave;
  /** 一度、自動では書かない入力として持った。取り消しの後もそのまま持つ。 */
  held?: boolean;
  /** 最初の保存から、項目の値が `base` の時だけ書く。 */
  compare?: boolean;
  /** この入力か、同じ文の前の入力を書けた時に呼ぶ。 */
  onSaved?: (value: string) => void;
  cancelled: boolean;
  failedBefore?: boolean;
  reported?: boolean;
  /** 一度選ばせた入力。項目の値が打つ前と同じになっても、欄へそのまま入れない。 */
  offered?: boolean;
  /** 行が無くて書けなかった。 */
  rowMissing?: boolean;
}

interface HeldSynopsisDraft {
  key: string;
  request: PendingSynopsisSave;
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
/** 保存できず、自動では書かない入力。全体の書き終えは、これがある間は失敗する。 */
let heldDrafts: readonly HeldSynopsisDraft[] = [];
let draftGeneration = 0;
let lastOrder = 0;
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
      (request) => request && isOpen(request),
    ),
  );
}

/**
 * 保存できず、まだ開いている欄が持つ入力（自動では書かない）があるか。閉じた
 * 欄が持つ分は数えない。開いた欄は、打った分が書けていないまま残って見える。
 */
export function hasOpenHeldSynopsisForNode(nodeId: string): boolean {
  return heldDrafts.some(
    ({ key, request }) =>
      key.split("\u0000").at(-1) === nodeId && isOpen(request),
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
 * 閉じた欄に残る失敗を、自動では書かない入力として持つ。後の書き終えで、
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
  releaseHeld(({ key, request }) => request.value === written && matches(key));
}

function holdClosedFailure(slot: SynopsisSaveSlot): void {
  const request = slot.failed?.request;
  if (!request || isOpen(request)) return;
  slot.failed = null;
  hold(slot, request);
  cleanupSlotIfIdle(slot);
}

function isOpen(request: PendingSynopsisSave): boolean {
  return request.isOpen?.() ?? true;
}

function hold(slot: SynopsisSaveSlot, request: PendingSynopsisSave): void {
  draftGeneration++;
  request.held = true;
  heldDrafts = [...heldDrafts, { key: slot.key, request }];
  notifyChange();
}

/** ほかの入力に替わって、もう自動では書かない入力を持ち、まだなら 1 回知らせる。 */
function holdReplaced(
  slot: SynopsisSaveSlot,
  request: PendingSynopsisSave,
): void {
  hold(slot, request);
  if (!request.reported)
    reportFailure(request, new Error("Replaced before it was saved"));
}

function releaseHeld(matches: (draft: HeldSynopsisDraft) => boolean): void {
  const kept = heldDrafts.filter((draft) => !matches(draft));
  if (kept.length === heldDrafts.length) return;
  draftGeneration++;
  heldDrafts = kept;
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

/** 閉じた欄の、自動では書かない入力。新しい順。 */
function closedHeld(key: string): PendingSynopsisSave[] {
  return heldDrafts
    .filter((draft) => draft.key === key && !isOpen(draft.request))
    .map((draft) => draft.request)
    .reverse();
}

function draftToShow(
  key: string,
  current: string | null,
): PendingSynopsisSave | undefined {
  const slot = slotsByKey.get(key);
  const waiting =
    slot?.pending ?? slot?.failed?.request ?? slot?.runningRequest;
  const held = closedHeld(key).filter((request) => !request.offered);
  return [waiting, ...held].find(
    (request): request is PendingSynopsisSave =>
      !!request &&
      !request.cancelled &&
      !isOpen(request) &&
      request.base === current,
  );
}

/**
 * 閉じた欄でまだ書けていない入力。次に開いた欄に見せる。項目の値が打つ前と
 * 違う時は返さない。
 */
export function unsavedSynopsisOf(
  key: string,
  current: string | null,
): string | undefined {
  return draftToShow(key, current)?.value;
}

export type HeldSynopsis = Readonly<Pick<PendingSynopsisSave, "value">>;

/**
 * まだ書けていない入力を見せていない欄で、その上に選ばせる入力。新しい物から
 * 1 つずつ。項目の値が打つ前と違う失敗は、自動では書けないので、ここで持つ。今の値と
 * 同じ文は、書けているので外す。描画の途中では呼ばない。
 */
export function offerHeldSynopsis(
  key: string,
  current: string | null,
): HeldSynopsis | undefined {
  const slot = slotsByKey.get(key);
  const failedBase = slot?.failed?.request.base;
  if (slot && failedBase !== undefined && failedBase !== current)
    holdClosedFailure(slot);
  const closed = closedHeld(key);
  const same = closed.filter(({ value }) => value === (current ?? ""));
  if (same.some(({ rowMissing }) => !rowMissing))
    releaseHeld(({ request }) => same.includes(request) && !request.rowMissing);
  const offered = closed.filter((request) => !same.includes(request));
  for (const request of offered) request.offered = true;
  return offered[0];
}

/** まだ持っているか。同じ文を書けた時と、捨てた時は持っていない。 */
export function isSynopsisHeld(held: HeldSynopsis): boolean {
  return heldDrafts.some(({ request }) => request === held);
}

/**
 * 持ち主が、保存できずに持っている同じ欄の入力（`except` 以外）を、書く待ちに戻す。
 * 選んだ文で置き換える前に、これを先に書く。待つ入力が既にあれば戻さず、持ったままにする。
 */
export function resumeOwnHeldSynopsis(
  key: string,
  owner: PendingSynopsisSaveOwner,
  except: HeldSynopsis,
): void {
  // 保留した順ではなく、打った順（order）で一番新しい入力を書く。
  const own = heldDrafts
    .filter(
      ({ key: heldKey, request }) =>
        heldKey === key && request.owner === owner && request !== except,
    )
    .reduce<
      PendingSynopsisSave | undefined
    >((latest, { request }) => (latest === undefined || request.order > latest.order ? request : latest), undefined);
  if (!own) return;
  const slot = slotsByKey.get(key);
  if (slot?.pending || slot?.failed || slot?.runningRequest) return;
  schedulePendingSynopsisSave({
    key,
    owner,
    value: own.value,
    persist: own.persist,
    onError: own.onError,
    isOpen: own.isOpen,
    base: own.base,
    shown: own.shown,
    compare: own.compare,
    onSaved: own.onSaved,
    delayMs: 0,
  });
}

/** 持ち主が、同じ欄に保存できず持っている入力（`except` 以外）があるか。 */
export function hasOwnHeldSynopsis(
  key: string,
  owner: PendingSynopsisSaveOwner,
  except: HeldSynopsis,
): boolean {
  return heldDrafts.some(
    ({ key: heldKey, request }) =>
      heldKey === key && request.owner === owner && request !== except,
  );
}

/** 保存済みの値のままにすると選んだ時に、持っている入力を捨てる。 */
export function discardHeldSynopsis(held: HeldSynopsis): void {
  releaseHeld(({ request }) => request === held);
}

/** 欄が開いているかは登録の外で変わるので、欄が閉じた時に見直しを知らせる。 */
export function refreshHeldSynopses(): void {
  if (heldDrafts.length > 0) notifyChange();
}

/** 閉じる欄で打った分だけを書き終える。見せただけの入力は、欄を閉じても書かない。 */
export async function flushSynopsisOnClose(
  key: string,
  owner: PendingSynopsisSaveOwner,
): Promise<void> {
  const slot = slotsByKey.get(key);
  const request = slot?.pending ?? slot?.failed?.request;
  refreshHeldSynopses();
  if (request?.owner === owner) await flushPendingSynopsisSave(key);
}

/** `next` が、`earlier` の入力か、その続きを画面で見た上で打たれたか。 */
function continues(
  next: PendingSynopsisSave | null | undefined,
  earlier: PendingSynopsisSave,
): next is PendingSynopsisSave {
  return (
    !!next &&
    ((next.owner === earlier.owner && next.order >= earlier.order) ||
      next.shown === earlier.value ||
      continues(next.replaced, earlier))
  );
}

/** `request` と、それが替えた入力を、新しい順に並べる。 */
function withReplaced(request: PendingSynopsisSave): PendingSynopsisSave[] {
  const chain = [request];
  for (let next = request.replaced; next; next = next.replaced)
    chain.push(next);
  return chain;
}

/**
 * 替えた入力を、替える前の待ちに入れる。別の入力が待っている時と、失敗した入力で
 * 別の欄の保存の途中の時は持つ。
 */
function putBack(slot: SynopsisSaveSlot, request?: PendingSynopsisSave): void {
  if (!request) return;
  // 替わっている間に、ほかの欄で書いた値があれば置き換えない。
  request.compare = true;
  if (!request.failedBefore && !request.held && !slot.pending && !slot.failed) {
    slot.pending = request;
    if (!slot.running) void startSlot(slot).catch(() => {});
    return;
  }
  if (slot.pending || slot.failed || slot.runningRequest || request.held)
    return holdReplaced(slot, request);
  const error = new Error("Replaced before it was saved");
  slot.failed = { request, error };
  if (!request.reported) reportFailure(request, error);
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
  // 閉じた欄の失敗を知らせるのは 1 回だけ。書き終えのたびには繰り返さない。
  const repeated = request.reported && !isOpen(request);
  request.reported = true;
  if (repeated) return;
  try {
    request.onError?.(error);
  } catch {
    // Persistence remains the authoritative failure. UI reporting is best-effort.
  }
}

function executeSave(request: PendingSynopsisSave): Promise<void> {
  try {
    const { value, base: expected } = request;
    // A retry after the field closed must not replace a value written since.
    const compare =
      request.compare || (request.failedBefore && !isOpen(request));
    return Promise.resolve(
      compare && expected !== undefined
        ? request.persist(value, { expected })
        : request.persist(value),
    );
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
        slot.pending.onSaved?.(request.value);
        slot.pending = null;
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = null;
        }
      }
      slot.failed = null;
      let later: PendingSynopsisSave | null | undefined = slot.pending;
      while (continues(later, request)) {
        later.base = request.value;
        // 書けた入力がもう替えた物は、続きの入力を取り消しても要らない。
        if (later.owner === request.owner) later.replaced = undefined;
        later = later.replaced;
      }
      releaseHeld(
        (draft) =>
          draft.key === slot.key && draft.request.value === request.value,
      );
      // 取り消しが間に合わずに書けた時は、替えた前の入力を持つ。同じ文なら書けている。
      if (
        request.cancelled &&
        request.replaced &&
        request.replaced.value !== request.value
      )
        holdReplaced(slot, request.replaced);
      request.onSaved?.(request.value);
    })
    .catch((error: unknown): never => {
      // A superseding edit is the value strict quiescence must protect. An
      // older failed attempt must neither veto nor overwrite that latest edit.
      // An edit typed in another field did not show this value, so keep it.
      request.failedBefore = true;
      request.rowMissing = error instanceof SynopsisRowMissingError;
      if (request.cancelled) {
        slot.runningRequest = null;
        putBack(slot, request.replaced);
      } else if (continues(slot.pending, request)) {
        const last = withReplaced(slot.pending).at(-1)!;
        if (
          last.owner !== request.owner &&
          last.shown === request.value &&
          !withReplaced(request).includes(last)
        )
          last.replaced = request;
      } else {
        // 比べて違った入力は、もう一度書いても同じなので、欄が開いていても持つ。
        const compared = request.compare || !isOpen(request);
        if (slot.pending || (compared && isVersionConflictError(error)))
          hold(slot, request);
        else slot.failed = { request, error };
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
  persist: PersistSynopsis;
  onError?: (error: unknown) => void;
  /** 打った欄がまだ画面にあるか。渡さなければ、ある物として扱う。 */
  isOpen?: () => boolean;
  /** 欄を開いた時に項目にあった値。渡せば、閉じた後の再試行はこの値の時だけ書く。 */
  base?: string | null;
  /** 打つ前に欄に見せていた `unsavedSynopsisOf` の値。 */
  shown?: string;
  /** 打たずに、見せた入力を書く時に立てる。最初の保存から `base` と比べる。 */
  compare?: boolean;
  onSaved?: (value: string) => void;
  delayMs?: number;
}): void {
  const slot = getSlot(options.key);
  if (slot.timer) clearTimeout(slot.timer);

  const held = heldDrafts
    .filter(({ key }) => key === options.key)
    .map(({ request }) => request);
  const sameField = [
    slot.pending,
    slot.failed?.request,
    slot.runningRequest,
    ...held,
  ].find((request) => request?.owner === options.owner && !request.cancelled);
  const next: PendingSynopsisSave = {
    owner: options.owner,
    order: ++lastOrder,
    value: options.value,
    persist: options.persist,
    onError: options.onError,
    isOpen: options.isOpen,
    base: sameField ? sameField.base : options.base,
    shown: options.shown,
    replaced:
      sameField?.replaced ??
      held.find(
        ({ owner, value }) =>
          owner !== options.owner && value === options.shown,
      ),
    compare: options.compare,
    onSaved: options.onSaved,
    cancelled: false,
  };
  // A new authoritative value supersedes what the same field typed before. A
  // value typed in another field was not on screen there, so it is kept.
  const other = slot.pending ?? slot.failed?.request;
  if (other && !continues(next, other)) {
    holdReplaced(slot, other);
  } else if (other && other.owner !== options.owner) {
    next.replaced ??= other;
  }
  releaseHeld(
    ({ key, request }) =>
      key === options.key &&
      (request.owner === options.owner || request === next.replaced),
  );
  draftGeneration++;
  slot.failed = null;
  slot.pending = next;
  slot.timer = setTimeout(() => {
    slot.timer = null;
    void startSlot(slot).catch(() => {});
  }, options.delayMs ?? DEFAULT_SAVE_DELAY_MS);
  notifyChange();
}

/**
 * Cancel only the edit owned by one mounted editor. A newer edit for the same
 * node may already belong to another virtualized surface and must survive. An
 * unsaved value from a closed field that this edit replaced is pending again.
 */
export function cancelPendingSynopsisSave(
  key: string,
  owner: PendingSynopsisSaveOwner,
): void {
  const slot = getSlot(key);
  let replaced: PendingSynopsisSave | undefined;
  releaseHeld((draft) => {
    if (draft.key !== key || draft.request.owner !== owner) return false;
    replaced = draft.request.replaced;
    return true;
  });
  if (slot.pending?.owner === owner) {
    draftGeneration++;
    replaced = slot.pending.replaced;
    slot.pending.cancelled = true;
    slot.pending = null;
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }
  if (slot.failed?.request.owner === owner) {
    draftGeneration++;
    replaced = slot.failed.request.replaced;
    slot.failed.request.cancelled = true;
    slot.failed = null;
  }
  const running = slot.runningRequest;
  if (running?.owner === owner) {
    if (!running.cancelled) draftGeneration++;
    running.cancelled = true;
    // 替えた入力は、同じ欄の保存の途中なら、その結果が出てから決める。
    running.replaced ??= replaced;
  } else {
    putBack(slot, replaced);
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
    if (slot.runningRequest) {
      slot.runningRequest.cancelled = true;
      slot.runningRequest.replaced = undefined;
    }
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
      ...heldDrafts.map(({ key, request }) => ({ key, value: request.value })),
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
