import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

/*
 * 欄の入力・保存の「入力あり」を、窓内で同期に読むための表。
 *
 * 印（欄の稿・変換中・未取消の保存失敗・保存列の末尾）の持ち主は、この file だけが持つ。
 * import の向きは gridBeatMutationQueue → この file の一方向。
 */

/** 作業場（開いている DB の identity）と作品。取り置いて、後で同じ値で問い合わせる。 */
export interface BeatInputScope {
  readonly workspace: WorkspaceIdentity | null;
  readonly projectId: string;
}

export interface BeatInputReading {
  readonly active: boolean;
  /** 印の所属が変わるたびに進む。変化の無い場面では同じ値を返す。 */
  readonly revision: number;
}

export function beatInputScope(): BeatInputScope {
  return {
    workspace: getCurrentWorkspaceIdentity(),
    projectId: getCurrentProjectId(),
  };
}

/** 場面の完全なキー。欄のキー（gridBeatScope）に使われるので、この形は変えない。 */
export function beatInputKey(scope: BeatInputScope, sceneId: string): string {
  return JSON.stringify([scope.workspace, scope.projectId, sceneId]);
}

type Owner = object;

/** 持ち主 → 印が作られた時の完全なキー。 */
const marks = new Map<Owner, string>();
/** 完全なキー → 番号。 */
const revisions = new Map<string, number>();

interface Subscriber {
  readonly wake: () => void;
  /** 最後に通知した、または登録した時点の番号。これより大きい時だけ呼ぶ。 */
  since: number;
  live: boolean;
}

interface Watch {
  readonly subscribers: Set<Subscriber>;
  scheduled: boolean;
}

/** 購読者がいる完全なキーだけを持つ。空になったら消す。 */
const watches = new Map<string, Watch>();

/** 印を足す。同じ持ち主が既に表にあれば何もしない（キーは付け替えない）。 */
export function addBeatInputMark(owner: Owner, key: string): void {
  if (marks.has(owner)) return;
  marks.set(owner, key);
  changed(key);
}

/** 印を外す。表に無ければ何もしない（番号も通知も変えない）。 */
export function removeBeatInputMark(owner: Owner): void {
  const key = marks.get(owner);
  if (key === undefined) return;
  marks.delete(owner);
  changed(key);
}

/** 表を変えた後に呼ぶ。番号を進め、購読者がいれば同じ同期区間の分を 1 回にまとめて通知する。 */
function changed(key: string): void {
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  const watch = watches.get(key);
  if (!watch || watch.scheduled) return;
  watch.scheduled = true;
  queueMicrotask(() => notify(key, watch));
}

function notify(key: string, watch: Watch): void {
  if (watches.get(key) !== watch) return;
  // 旗は wake の前に下ろす。wake の中で起きた変化を取りこぼさないため。
  watch.scheduled = false;
  const current = revisions.get(key) ?? 0;
  for (const subscriber of [...watch.subscribers]) {
    if (!subscriber.live || subscriber.since >= current) continue;
    subscriber.since = current;
    try {
      subscriber.wake();
    } catch {
      // wake は再検査の契機だけ。例外は呼び手の責任で、保存列・印には波及させない。
    }
  }
}

/** この場面の印が今 1 つでも残っているかと、番号。 */
export function beatInputState(
  scope: BeatInputScope,
  sceneId: string,
): BeatInputReading {
  const key = beatInputKey(scope, sceneId);
  let active = false;
  for (const marked of marks.values()) {
    if (marked === key) {
      active = true;
      break;
    }
  }
  return { active, revision: revisions.get(key) ?? 0 };
}

/**
 * 番号が進んだ時に wake を呼ぶ。登録より前の変化は呼ばない（現状は beatInputState で読む）。
 * 返す関数は何度呼んでもよい。
 */
export function subscribeBeatInput(
  scope: BeatInputScope,
  sceneId: string,
  wake: () => void,
): () => void {
  const key = beatInputKey(scope, sceneId);
  let watch = watches.get(key);
  if (!watch) {
    watch = { subscribers: new Set(), scheduled: false };
    watches.set(key, watch);
  }
  const owner = watch;
  const subscriber: Subscriber = {
    wake,
    since: revisions.get(key) ?? 0,
    live: true,
  };
  owner.subscribers.add(subscriber);
  return () => {
    if (!subscriber.live) return;
    subscriber.live = false;
    owner.subscribers.delete(subscriber);
    if (owner.subscribers.size === 0 && watches.get(key) === owner) {
      watches.delete(key);
    }
  };
}

/** 試験の後始末。予約済みの通知は、表が空になった後は何も呼ばない。 */
export function _resetBeatInputStateForTests(): void {
  for (const watch of watches.values()) {
    for (const subscriber of watch.subscribers) subscriber.live = false;
  }
  watches.clear();
  revisions.clear();
  marks.clear();
}

/** 試験用の件数。製品コードからは使わない。 */
export function _beatInputStateCountsForTests() {
  let subscribers = 0;
  let scheduled = 0;
  for (const watch of watches.values()) {
    subscribers += watch.subscribers.size;
    if (watch.scheduled) scheduled += 1;
  }
  return {
    marks: marks.size,
    revisions: revisions.size,
    watches: watches.size,
    subscribers,
    scheduled,
  };
}
