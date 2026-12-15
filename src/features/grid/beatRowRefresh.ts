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
const cards = new Map<Element, Card>();
const visible = new Map<string, Set<Element>>();
const pending = new Set<string>();
type Resolve = (row: BeatRow | undefined) => void;
const priority = new Map<string, Resolve[]>();
type Receiver = (rows: ReadonlyMap<string, BeatRow>) => void;
let receive: Receiver | undefined;
let busy = false;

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
  // 仮想リストの先読み行は、交差通知が届く前に画面内に入ることがある。
  if (!stillVisible(id)) {
    for (const [element, card] of cards) {
      if (card.id === id) updateVisibility(card, element);
    }
    if (!visible.has(id)) return Promise.resolve(undefined);
  }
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

function stillVisible(id: string) {
  const group = visible.get(id);
  if (!group) return false;
  for (const element of group) {
    if (intersectsBeatCard(element)) continue;
    hide(id, element);
    // 通知前に元の位置まで戻ると交差の変化が届かないので、初回通知を取り直す。
    observer?.unobserve(element);
    observer?.observe(element);
  }
  return group.size > 0;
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

function updateVisibility(card: Card, element: Element) {
  if (!isCurrent(card) || !intersectsBeatCard(element)) {
    hide(card.id, element);
    return;
  }
  const group = visible.get(card.id) ?? new Set<Element>();
  // 復帰や優先指定で先に登録済みなら、後着の交差通知では読み直さない。
  if (group.has(element)) return;
  if (!visible.size) {
    window.addEventListener("focus", refresh);
    stopChanges = subscribeBeatRowChanges(enqueue, refresh);
  }
  visible.set(card.id, group.add(element));
  enqueue(card.id);
}

function intersect(
  entries: IntersectionObserverEntry[],
  source: IntersectionObserver,
) {
  if (source !== observer) return;
  for (const { target, intersectionRatio } of entries) {
    const card = cards.get(target);
    if (!card) continue;
    if (intersectionRatio) updateVisibility(card, target);
    else hide(card.id, target);
  }
}

function connect() {
  if (!receive || !cards.size || stop) return;
  // 最大化・Zen・面切替では祖先の visibility と inert が一緒に変わる。
  // 交差が変わらない場合も、inert の変更を合図に実際の表示を調べ直す。
  const layout = new MutationObserver((changes) => {
    for (const [element, card] of cards) {
      if (changes.some(({ target }) => target.contains(element)))
        updateVisibility(card, element);
    }
  });
  function reset() {
    layout.disconnect();
    observer?.disconnect();
    observer = undefined;
    for (const id of visible.keys()) forget(id);
  }
  function start() {
    reset();
    if (document.hidden) return;
    layout.observe(document, { subtree: true, attributeFilter: ["inert"] });
    observer = new IntersectionObserver(intersect, {
      threshold: Number.EPSILON,
    });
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
    cards.delete(element);
    hide(id, element);
    if (!cards.size) stop?.();
  };
}

export function registerBeatRowReceiver(receiver: Receiver) {
  stop?.();
  receive = receiver;
  connect();
  return () => {
    if (receive !== receiver) return;
    receive = undefined;
    stop?.();
  };
}
