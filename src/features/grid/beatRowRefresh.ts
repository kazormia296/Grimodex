import { createContext } from "react";
import {
  getLoadedProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { intersectsBeatCard } from "./beatCardIntersection";
import { subscribeBeatRowChanges } from "./beatRowChanges";
import { readBeatRows, type BeatRow } from "./readBeatRows";

// 非表示のパネルは keepalive でもカードを登録しない。
export const BeatRowRevision = createContext<number | null>(null);
type Card = { id: string; projectId: string; revision: number };
// 監視の境は 0.5% ごと。交差の小さな食い違いが静止した後で内へ入った時も、境を越えて通知が届く。
const THRESHOLDS = [
  Number.EPSILON,
  ...Array.from({ length: 200 }, (_, i) => (i + 1) / 200),
];
const cards = new Map<Element, Card>();
const visible = new Map<string, Set<Element>>();
const pending = new Set<string>();
type Resolve = (row: BeatRow | undefined) => void;
const priority = new Map<string, Resolve[]>();
type Receiver = (rows: ReadonlyMap<string, BeatRow>) => void;
let receive: Receiver | undefined;
// 登録ごとの識別子。古い解除は、後の登録を止めない。
let registration: object | undefined;
let busy = false;
// 監視が最後に報告した交差の有無と矩形。付け直しの要否を決める記憶。
type Report = { intersecting: boolean; rect: DOMRectReadOnly };
let reports = new WeakMap<Element, Report>();

function enqueue(id: string) {
  if (!receive || !visible.has(id)) return;
  pending.add(id);
  if (busy) return;
  busy = true;
  queueMicrotask(drain);
}

async function drain() {
  while (pending.size) {
    const first = priority.entries().next().value;
    const ids = (first ? [first[0]] : [...pending]).filter(stillVisible);
    if (!ids.length) continue;
    // 同じ ID が再表示されても、前の表示に対する結果は渡さない。
    const batch = new Map(ids.map((id) => [id, visible.get(id)]));
    for (const id of ids) {
      pending.delete(id);
      priority.delete(id);
    }
    let result: BeatRow | undefined;
    try {
      const rows = await readBeatRows(ids);
      const current = new Map<string, BeatRow>();
      for (const [id, group] of batch) {
        const row = rows.get(id);
        if (
          visible.get(id) === group &&
          stillVisible(id) &&
          row?.projectId === getLoadedProjectId()
        )
          current.set(id, row);
      }
      if (current.size) receive?.(current);
      result = current.get(ids[0]);
    } catch {
      // 読めなかった行は空とみなさず、次の契機まで待つ。
    }
    for (const resolve of first?.[1] ?? []) resolve(result);
  }
  busy = false;
}

export function refreshBeatRowFirst(id: string): Promise<BeatRow | undefined> {
  if (!receive || !observer) return Promise.resolve(undefined);
  // 仮想リストの先読み行は、交差通知が届く前に画面内に入ることがある。同じ判定で確かめる。
  for (const [element, card] of [...cards]) {
    if (card.id === id) judge(card, element);
  }
  if (!visible.has(id)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const waiters = priority.get(id) ?? [];
    waiters.push(resolve);
    priority.set(id, waiters);
    enqueue(id);
  });
}

const refresh = () => visible.forEach((_, id) => enqueue(id));
let stopChanges: (() => void) | undefined;

function forget(id: string) {
  visible.delete(id);
  if (!visible.size) {
    window.removeEventListener("focus", refresh);
    stopChanges?.();
    stopChanges = undefined;
  }
  pending.delete(id);
  for (const resolve of priority.get(id) ?? []) resolve(undefined);
  priority.delete(id);
}

function hide(id: string, element: Element) {
  const group = visible.get(id);
  if (group?.delete(element) && !group.size) forget(id);
}

let observer: IntersectionObserver | undefined;
let stop: (() => void) | undefined;

function show(card: Card, element: Element) {
  const group = visible.get(card.id) ?? new Set<Element>();
  // 復帰や優先指定で先に登録済みなら、後着の通知では読み直さない。
  if (group.has(element)) return;
  if (!visible.size) {
    window.addEventListener("focus", refresh);
    stopChanges = subscribeBeatRowChanges(enqueue, refresh);
  }
  visible.set(card.id, group.add(element));
  enqueue(card.id);
}

// 見えているかは、通知・指定・inert・読取の前・受け渡しの前のどこでも、この同期の判定で決める。
function judge(card: Card, element: Element, report?: Report) {
  if (report) reports.set(element, report);
  const inside = isCurrent(card) && intersectsBeatCard(element);
  if (inside) show(card, element);
  else hide(card.id, element);
  resync(element, inside);
}

// 監視の記憶が判定と食い違い、かつ計測の後に要素が動いていた時だけ付け直す。
// 動いていない食い違い（CSS の非表示や小数の丸め）は付け直さず、繰り返さない。
function resync(element: Element, inside: boolean) {
  const report = reports.get(element);
  if (!report || report.intersecting === inside) return;
  if (sameRect(report.rect, element.getBoundingClientRect())) return;
  reports.delete(element);
  observer?.unobserve(element);
  observer?.observe(element);
}

function sameRect(a: DOMRectReadOnly, b: DOMRectReadOnly) {
  return (
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  );
}

function stillVisible(id: string) {
  for (const element of [...(visible.get(id) ?? [])]) {
    const card = cards.get(element);
    if (card) judge(card, element);
    else hide(id, element);
  }
  return (visible.get(id)?.size ?? 0) > 0;
}

function isCurrent(card: Card) {
  return (
    card.projectId === getLoadedProjectId() &&
    card.revision === getCurrentWorkspaceIdentity()?.openRevision
  );
}

function observe(card: Card, element: Element) {
  if (isCurrent(card)) observer?.observe(element);
}

function intersect(
  entries: IntersectionObserverEntry[],
  source: IntersectionObserver,
) {
  if (source !== observer) return;
  for (const { target, isIntersecting, boundingClientRect } of entries) {
    const card = cards.get(target);
    if (card)
      judge(card, target, {
        intersecting: isIntersecting,
        rect: boundingClientRect,
      });
  }
}

function connect() {
  if (!receive || !cards.size || stop) return;
  // 最大化・Zen・面切替では祖先の visibility と inert が一緒に変わる。
  // 交差が変わらない場合も、inert の変更を合図に実際の表示を調べ直す。
  const layout = new MutationObserver((changes) => {
    for (const [element, card] of [...cards]) {
      if (changes.some(({ target }) => target.contains(element)))
        judge(card, element);
    }
  });
  function reset() {
    layout.disconnect();
    observer?.disconnect();
    observer = undefined;
    reports = new WeakMap();
    for (const id of visible.keys()) forget(id);
  }
  function start() {
    reset();
    if (document.hidden) return;
    layout.observe(document, { subtree: true, attributeFilter: ["inert"] });
    observer = new IntersectionObserver(intersect, { threshold: THRESHOLDS });
    cards.forEach(observe);
  }
  const onVisibility = () =>
    document.hidden || !observer ? start() : refresh();
  let owner = getCurrentWorkspaceIdentity();
  const stopWorkspace = subscribeCurrentWorkspaceIdentity((now) => {
    if (owner && isCurrentWorkspaceIdentity(owner)) return;
    owner = now;
    start();
  });
  const stopProject = subscribeCurrentProjectChange(start);
  document.addEventListener("visibilitychange", onVisibility);
  stop = () => {
    reset();
    stopWorkspace();
    stopProject();
    document.removeEventListener("visibilitychange", onVisibility);
    stop = undefined;
  };
  start();
}

export function watchBeatCard(
  element: Element,
  id: string,
  projectId: string,
  revision: number,
) {
  const card = { id, projectId, revision };
  cards.set(element, card);
  if (observer) observe(card, element);
  else connect();
  return () => {
    observer?.unobserve(element);
    reports.delete(element);
    cards.delete(element);
    hide(id, element);
    if (!cards.size) stop?.();
  };
}

export function registerBeatRowReceiver(receiver: Receiver) {
  stop?.();
  const token = {};
  registration = token;
  receive = receiver;
  connect();
  return () => {
    if (registration !== token) return;
    registration = undefined;
    receive = undefined;
    stop?.();
  };
}
