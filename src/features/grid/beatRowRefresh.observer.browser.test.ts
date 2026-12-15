import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { intersectsBeatCard } from "./beatCardIntersection";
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

function board(height = "200px") {
  const element = document.createElement("div");
  element.style.cssText = `position:fixed;left:0;top:0;width:300px;height:${height};overflow:hidden`;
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
) {
  const element = document.createElement("div");
  element.style.cssText = `position:absolute;left:0;top:${top}px;width:100px;height:${height}px`;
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
