import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { intersectsBeatCard, type ClipBox } from "./beatCardIntersection";
import {
  refreshBeatRowFirst,
  registerBeatRowReceiver,
  watchBeatCard,
} from "./beatRowRefresh";
import { readBeatRows, type BeatRow } from "./readBeatRows";

vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));

const read = vi.mocked(readBeatRows);
const receive = vi.fn<(rows: ReadonlyMap<string, BeatRow>) => void>();
const workspace = { path: "/grid.gdx", openRevision: 1 };
const rows = (ids: readonly string[]) =>
  new Map<string, BeatRow>(
    ids.map((id) => [
      id,
      {
        id,
        projectId: "p",
        parentId: null,
        nodeType: "scene",
        archivedAt: null,
        fileBacked: false,
        version: 7,
        beats: [],
      },
    ]),
  );

// 実の IntersectionObserver を包む。配送を溜めて任意の時点で渡し、観察の回数を数える。
let held: Array<() => void> | undefined;
const computed = new Map<Element, IntersectionObserverEntry>();
const observed: Element[] = [];
const boards: HTMLElement[] = [];
const disposers: Array<() => void> = [];
const openReads: Array<() => void> = [];

const hold = () => {
  held = [];
};
// 溜めた配送を順に渡す。以後は計算の時点で渡す。
const release = () => {
  const queue = held ?? [];
  held = undefined;
  for (const deliver of queue) deliver();
};
const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
// 交差の計算は描画の段で行われるため、数フレーム置いてから見る。
const frames = async (count = 3) => {
  for (let n = 0; n < count; n++) await frame();
};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function board(height = "200px", width = "300px") {
  const element = document.createElement("div");
  element.style.cssText = `position:fixed;left:0;top:0;width:${width};height:${height};overflow:hidden`;
  document.body.append(element);
  boards.push(element);
  return element;
}

function card(
  parent: HTMLElement,
  id: string,
  top: number,
  revision = 1,
  height = 40,
  width = 100,
) {
  const element = document.createElement("div");
  element.style.cssText = `position:absolute;left:0;top:${top}px;width:${width}px;height:${height}px`;
  parent.append(element);
  disposers.push(watchBeatCard(element, id, "p", revision));
  return {
    element,
    move: (y: number) => {
      element.style.top = `${y}px`;
    },
  };
}

function listen() {
  const stop = registerBeatRowReceiver(receive);
  disposers.push(stop);
  return stop;
}

// 次の読取を保留にする。返した関数で完了させる。
function holdNextRead() {
  let finish: (() => void) | undefined;
  read.mockImplementationOnce(
    (ids) =>
      new Promise((resolve) => {
        finish = () => resolve(rows(ids));
      }),
  );
  const done = () => finish?.();
  openReads.push(done);
  return done;
}

beforeEach(() => {
  publishCurrentProjectId("p");
  setCurrentWorkspaceIdentity(workspace);
  read.mockReset().mockImplementation(async (ids) => rows(ids));
  receive.mockClear();
  held = undefined;
  observed.length = 0;
  computed.clear();
  const Native = window.IntersectionObserver;
  class Wrapped extends Native {
    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      super((list, source) => {
        for (const entry of list) computed.set(entry.target, entry);
        if (held) held.push(() => callback(list, source));
        else callback(list, source);
      }, options);
    }
    observe(target: Element) {
      observed.push(target);
      super.observe(target);
    }
  }
  vi.stubGlobal("IntersectionObserver", Wrapped);
});

afterEach(() => {
  for (const done of openReads.splice(0)) done();
  held = undefined;
  for (const dispose of disposers.splice(0).reverse()) dispose();
  for (const element of boards.splice(0)) element.remove();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("P1-1: 画面外の時点の「交差なし」の通知が配送待ちの間に画面内へ戻り、指定の 1 件を呼んでも、古い通知の後で待機組より先に行を返す", async () => {
  listen();
  const area = board();
  const a = card(area, "a", 0);
  card(area, "c", 60);
  const finishFirst = holdNextRead();
  await frames();
  expect(read).toHaveBeenCalledOnce();
  hold();
  a.move(-200);
  await frames();
  a.move(0);
  window.dispatchEvent(new Event("focus"));
  const priority = refreshBeatRowFirst("a");
  release();
  finishFirst();
  expect(await priority).toEqual(rows(["a"]).get("a"));
  await frames();
  expect(read.mock.calls.slice(1)).toEqual([[["a"]], [["c"]]]);
});

it("P1-2: 「交差あり」の通知を画面外で受け取り、次の計測の前に戻しても読み直す。2 回続けても同じ", async () => {
  listen();
  const area = board();
  const a = card(area, "a", -200);
  await frames();
  expect(read).not.toHaveBeenCalled();
  // 1 回目: 画面外で配送された「交差あり」を同期の判定で外し、戻った後の初回通知で入る。
  hold();
  a.move(0);
  await frames();
  a.move(-200);
  release();
  a.move(0);
  await frames();
  expect(read.mock.calls).toEqual([[["a"]]]);
  // 2 回目: 入っている行でも、「交差なし」と「交差あり」の両方を溜めて外れた時に同じ扱い。
  hold();
  a.move(-200);
  await frames();
  a.move(0);
  await frames();
  a.move(-200);
  release();
  a.move(0);
  await frames();
  expect(read.mock.calls).toEqual([[["a"]], [["a"]]]);
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).toHaveBeenCalledTimes(3);
});

it("規則 2: inert の変化を合図に画面外で外し、次の計測の前に戻っても初回通知で取り直す", async () => {
  listen();
  const area = board();
  const a = card(area, "a", 0);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  read.mockClear();
  a.move(-200);
  area.inert = true;
  await tick();
  a.move(0);
  await frames();
  expect(read.mock.calls).toEqual([[["a"]]]);
  read.mockClear();
  area.inert = false;
  await tick();
  expect(read).not.toHaveBeenCalled();
});

it("規則 2: 指定の 1 件の判定で画面外になった時も、次の計測の前に戻れば取りこぼさない", async () => {
  listen();
  const area = board();
  const a = card(area, "a", 0);
  await frames();
  read.mockClear();
  a.move(-200);
  expect(await refreshBeatRowFirst("a")).toBeUndefined();
  a.move(0);
  await frames();
  expect(read.mock.calls).toEqual([[["a"]]]);
});

it("規則 2 の逆向き: 古い「交差なし」の通知で判定が真なら入れ、次の計測の前に外へ出た時は残さない", async () => {
  listen();
  const area = board();
  const a = card(area, "a", 0);
  await frames();
  read.mockClear();
  hold();
  a.move(-200);
  await frames();
  expect(await refreshBeatRowFirst("a")).toBeUndefined();
  a.move(0);
  release();
  await tick();
  expect(read.mock.calls).toEqual([[["a"]]]);
  a.move(-200);
  await frames();
  read.mockClear();
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).not.toHaveBeenCalled();
});

it("規則 3: CSS で隠れて交差は残る間、判定が偽のまま観察と読取は増えない。戻ると 1 回だけ読む", async () => {
  listen();
  const area = board();
  card(area, "a", 0);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  read.mockClear();
  area.style.visibility = "hidden";
  window.dispatchEvent(new Event("focus"));
  await frames();
  const observes = observed.length;
  for (let n = 0; n < 3; n++) {
    window.dispatchEvent(new Event("focus"));
    expect(await refreshBeatRowFirst("a")).toBeUndefined();
  }
  await frames(5);
  expect(observed.length).toBe(observes);
  expect(read).not.toHaveBeenCalled();
  area.style.visibility = "";
  area.inert = true;
  await tick();
  area.inert = false;
  await tick();
  await frames();
  expect(read).toHaveBeenCalledOnce();
});

it("規則 3: 小数の切り取り枠に 1 px 未満で重なって静止しても観察と読取は増えず、2 px ほど内へ動くと読む", async () => {
  listen();
  const area = board("100.4px");
  const a = card(area, "a", 100.1);
  await frames();
  expect(computed.get(a.element)?.isIntersecting).toBe(true);
  expect(intersectsBeatCard(a.element)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const observes = observed.length;
  for (let n = 0; n < 3; n++) {
    expect(await refreshBeatRowFirst("a")).toBeUndefined();
  }
  await frames(5);
  expect(observed.length).toBe(observes);
  expect(read).not.toHaveBeenCalled();
  a.move(98);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0]).toEqual(["a"]);
  window.dispatchEvent(new Event("focus"));
  await frames();
  expect(read).toHaveBeenCalledTimes(2);
});

it("規則 2: 指定の 1 件の判定で切り取り枠の外と見なした後、同じ処理の中で枠が戻っても、カードは動かないまま次の計測で読み直す", async () => {
  listen();
  const area = board();
  const a = card(area, "a", 60);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  read.mockClear();
  const before = a.element.getBoundingClientRect().top;
  area.style.height = "40px";
  expect(await refreshBeatRowFirst("a")).toBeUndefined();
  area.style.height = "200px";
  expect(a.element.getBoundingClientRect().top).toBe(before);
  await frames();
  expect(read.mock.calls).toEqual([[["a"]]]);
});

it("規則 3: 高さ 1,600 px のカードでも、小数の食い違いで静止した後に 2 px ほど内へ動けば読む", async () => {
  listen();
  const area = board("200.4px");
  const a = card(area, "a", 200.1, 1, 1600);
  await frames();
  expect(computed.get(a.element)?.isIntersecting).toBe(true);
  expect(intersectsBeatCard(a.element)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  a.move(198);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0]).toEqual(["a"]);
});

it("P2-1: 幅 280・高さ 4,000 px のカードは、判定が偽の交差（重なり 0.3 px）で静止しても観察と読取が増えず、2 px ほど内へ動くと読む", async () => {
  listen();
  const area = board("200.4px");
  const a = card(area, "a", 200.1, 1, 4000, 280);
  await frames();
  expect(computed.get(a.element)?.isIntersecting).toBe(true);
  expect(intersectsBeatCard(a.element)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const observes = observed.length;
  await frames(5);
  expect(observed.length).toBe(observes);
  expect(read).not.toHaveBeenCalled();
  a.move(198);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0]).toEqual(["a"]);
});

it("P2-1: 横に 1 割ほどしか見えない切り取り枠でも、判定が偽の交差で静止した後、2 px ほど内へ動くと読む", async () => {
  listen();
  const area = board("200.4px", "28.4px");
  const a = card(area, "a", 200.1, 1, 4000, 280);
  await frames();
  expect(computed.get(a.element)?.isIntersecting).toBe(true);
  expect(intersectsBeatCard(a.element)).toBe(false);
  expect(read).not.toHaveBeenCalled();
  const observes = observed.length;
  await frames(5);
  expect(observed.length).toBe(observes);
  expect(read).not.toHaveBeenCalled();
  a.move(198.1);
  await frames();
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][0]).toEqual(["a"]);
});

it("P2-2: 枠だけが一時的に変わって判定が偽になり、枠が戻った後も、戻った後の初回通知で 1 回だけ読む", async () => {
  listen();
  const area = board("40px");
  card(area, "a", 60);
  await frames();
  expect(read).not.toHaveBeenCalled();
  hold();
  area.style.height = "200px";
  await frames();
  area.style.height = "40px";
  release();
  area.style.height = "200px";
  await frames();
  expect(read.mock.calls).toEqual([[["a"]]]);
  expect(receive.mock.calls.map(([rows]) => [...rows.keys()])).toEqual([["a"]]);
});

it("P2-3: 切り取りの覚えを使っても使わなくても、判定の結果は同じ", async () => {
  // 外の枠は縦に動く。その中の 12 段の入れ子は、段ごとに X だけ・Y だけ・両方・切り取り無しを循環させ、border を付ける。
  const outer = board("300px", "400px");
  outer.style.overflow = "auto";
  const spacer = document.createElement("div");
  spacer.style.height = "600px";
  outer.append(spacer);
  const clips = [
    "overflow-x:clip",
    "overflow-y:clip",
    "overflow:hidden",
    "overflow:visible",
  ];
  let parent: HTMLElement = outer;
  for (let depth = 0; depth < 12; depth++) {
    const child = document.createElement("div");
    child.style.cssText = `position:relative;margin:${depth % 3}px 0 0 ${depth % 4}px;border:2px solid transparent;width:${360 - depth * 9}px;height:${320 - depth * 12}px;${clips[depth % clips.length]}`;
    parent.append(child);
    parent = child;
  }
  const cards: HTMLElement[] = [];
  for (const [left, top] of [
    [-20, 10],
    [40, 60],
    [90, 150],
    [150, 230],
    [10, 300],
    [200, 120],
    [260, 40],
    [120, 280],
  ]) {
    const element = document.createElement("div");
    element.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:60px;height:50px`;
    parent.append(element);
    cards.push(element);
  }
  const results: boolean[] = [];
  for (const scroll of [0, 90, 170, 260, 340, 450, 540]) {
    outer.scrollTop = scroll;
    expect(outer.scrollTop).toBe(scroll);
    // 1 回の配送に当たる範囲は、1 つの Map を全カードで共有する（製品の使い方）。
    const shared = new Map<Element, ClipBox | null>();
    for (const card of cards) {
      const plain = intersectsBeatCard(card);
      expect(intersectsBeatCard(card, new Map()), `scroll ${scroll}`).toBe(
        plain,
      );
      expect(intersectsBeatCard(card, shared), `scroll ${scroll} 共有`).toBe(
        plain,
      );
      results.push(plain);
    }
  }
  // 全部が同じ結果だと一致の確かめが空になるので、真と偽の両方が出ていることを見る。
  expect(results).toContain(true);
  expect(results).toContain(false);
});
