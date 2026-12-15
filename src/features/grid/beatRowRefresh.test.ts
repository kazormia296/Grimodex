// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { readBeatRows, type BeatRow } from "./readBeatRows";
import {
  refreshBeatRowFirst,
  registerBeatRowReceiver,
  watchBeatCard,
} from "./beatRowRefresh";

vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));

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
const read = vi.mocked(readBeatRows);
const receive = vi.fn<(rows: ReadonlyMap<string, BeatRow>) => void>();
const focus = () => window.dispatchEvent(new Event("focus"));
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const disposers: Array<() => void> = [];
const observed = new Map<Element, (visible: boolean) => void>();

function card(id: string, revision = 1) {
  const node = document.createElement("div");
  const remove = watchBeatCard(node, id, "p", revision);
  disposers.push(remove);
  const show = (visible = true) => observed.get(node)?.(visible);
  show();
  return { show, remove };
}
function listen() {
  const stop = registerBeatRowReceiver(receive);
  disposers.push(stop);
  return stop;
}
function hold() {
  let release!: () => void;
  read.mockImplementationOnce(
    (ids) => new Promise((resolve) => (release = () => resolve(rows(ids)))),
  );
  return () => release();
}
function tree(sceneId: string, projectId = "p") {
  return processExternalEventsForTest(
    [
      {
        id: 1,
        projectId,
        sequence: 1,
        eventUid: "uid",
        sessionId: "other",
        domain: "tree",
        opType: "tree.node.patch",
        entityType: "tree_node",
        entityId: sceneId,
        sceneId,
        payload: "{}",
        timestamp: 1,
        prevHash: "0",
        hash: "1",
      },
    ],
    projectId,
  );
}

beforeEach(() => {
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  publishCurrentProjectId("p");
  setCurrentWorkspaceIdentity(workspace);
  read.mockReset().mockImplementation(async (ids) => rows(ids));
  receive.mockClear();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private notify: IntersectionObserverCallback) {}
      observe(target: Element) {
        observed.set(target, (isIntersecting) =>
          this.notify(
            [
              {
                target,
                isIntersecting,
                intersectionRatio: +isIntersecting,
              } as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver,
          ),
        );
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
});

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  expect(observed.size).toBe(0);
  stopExternalWriteFeed();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("受け手なしなら表示・通知・復帰・優先のどれでも読まない", async () => {
  card("a");
  await tree("a");
  focus();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(await refreshBeatRowFirst("a")).toBeUndefined();
  await flush();
  expect(read).not.toHaveBeenCalled();
});

it("重複表示をまとめ、取り込んだ tree は同じ作品の見えている場面だけを読む", async () => {
  listen();
  card("a");
  const copy = card("a");
  card("b");
  await flush();
  expect(read.mock.calls).toEqual([[["a", "b"]]]);
  expect(receive).toHaveBeenCalledWith(rows(["a", "b"]));
  copy.remove();
  await tree("offscreen");
  await tree("a", "other");
  await tree("a");
  await flush();
  expect(read.mock.calls.slice(1)).toEqual([[["a"]]]);
  focus();
  await flush();
  expect(read.mock.calls.slice(2)).toEqual([[["a", "b"]]]);
});

it("実行中は重ねず、何度来ても次は一組。優先の一件はその前に読む", async () => {
  listen();
  const release = hold();
  const finishPriority = hold();
  card("a");
  card("b");
  card("c");
  await flush();
  focus();
  await tree("a");
  await tree("b");
  focus();
  const priority = refreshBeatRowFirst("b");
  await flush();
  expect(read).toHaveBeenCalledOnce();
  release();
  await flush();
  expect(read.mock.calls.slice(1)).toEqual([[["b"]]]);
  finishPriority();
  expect(await priority).toEqual(rows(["b"]).get("b"));
  await flush();
  expect(read.mock.calls.slice(2)).toEqual([[["a", "c"]]]);
  expect(receive).toHaveBeenCalledTimes(3);
});

it.each([
  "画面外",
  "取り外し",
  "作品往復",
  "同じ作業場の開き直し",
  "受け手解除",
])("%sで保留と実行中の結果を失効させる", async (exit) => {
  const stop = listen();
  const release = hold();
  const a = card("a");
  await flush();
  focus();
  const priority = refreshBeatRowFirst("a");
  if (exit === "画面外") a.show(false);
  if (exit === "取り外し") a.remove();
  if (exit === "作品往復") {
    publishCurrentProjectId("other");
    publishCurrentProjectId("p");
  }
  if (exit === "同じ作業場の開き直し") {
    setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
    a.show();
  }
  if (exit === "受け手解除") stop();
  release();
  focus();
  await flush();
  expect(await priority).toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
});

it("交替前のカードの監視を外し、次の世代は前の読取が終わってから始める", async () => {
  listen();
  const release = hold();
  card("a");
  await flush();
  setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
  expect.soft(observed.size).toBe(0);
  card("a", 2);
  await flush();
  expect(read).toHaveBeenCalledOnce();
  release();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(receive.mock.calls).toEqual([[rows(["a"])]]);
  publishCurrentProjectId("q");
  expect(observed.size).toBe(0);
});

it("再表示した同じ ID には新しい結果だけを返し、ほかの行は捨てない", async () => {
  listen();
  const release = hold();
  const a = card("a");
  card("b");
  await flush();
  a.show(false);
  a.show();
  release();
  await flush();
  expect(receive.mock.calls).toEqual([[rows(["b"])], [rows(["a"])]]);
});

it("失敗は空のビートに置き換えず、次の表示復帰で読み直す", async () => {
  listen();
  read.mockRejectedValueOnce(new Error("read failed"));
  const a = card("a");
  await flush();
  expect(read).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  focus();
  await flush();
  expect(read).toHaveBeenCalledOnce();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  a.show();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(receive.mock.calls).toEqual([[rows(["a"])]]);
});
