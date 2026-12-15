// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { readBeatRows, type BeatRow } from "./readBeatRows";
import {
  refreshBeatRowFirst,
  registerBeatRowReceiver,
  watchBeatCard,
} from "./beatRowRefresh";

vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));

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
const observed = new Map<
  Element,
  (isIntersecting: boolean, boundingClientRect: DOMRectReadOnly) => void
>();

function card(id: string, revision = 1) {
  const node = document.body.appendChild(document.createElement("div"));
  // 見えているかは同期の判定が決める。通知は、その時点の矩形を載せて届く。
  let rect = new DOMRect(5, 5, 40, 40);
  node.getBoundingClientRect = () => rect;
  disposers.push(() => node.remove());
  const remove = watchBeatCard(node, id, "p", revision);
  disposers.push(remove);
  const show = (visible = true) => {
    rect = new DOMRect(5, visible ? 5 : 2000, 40, 40);
    observed.get(node)?.(visible, rect);
  };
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
function change(
  domain: string,
  opType: string,
  entityType: string,
  entityId: string,
  sceneId: string | null,
  payload: object,
  projectId = "p",
) {
  return {
    id: 1,
    projectId,
    sequence: 1,
    eventUid: "uid",
    sessionId: "other",
    domain,
    opType,
    entityType,
    entityId,
    sceneId,
    payload: JSON.stringify(payload),
    timestamp: 1,
    prevHash: "0",
    hash: "1",
  };
}
function tree(sceneId: string, projectId = "p") {
  const patch = {
    fields: ["archivedAt"],
    before: { archivedAt: null },
    after: { archivedAt: "2026-12-15T00:00:00Z" },
  };
  return processExternalEventsForTest(
    [
      change(
        "tree",
        "tree.node.patch",
        "tree_node",
        sceneId,
        sceneId,
        patch,
        projectId,
      ),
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
        observed.set(target, (isIntersecting, boundingClientRect) =>
          this.notify(
            [
              {
                target,
                isIntersecting,
                intersectionRatio: +isIntersecting,
                boundingClientRect,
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
  expect(observed.size).toBe(0);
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

it.each([
  change("tree", "tree.aiPlanUndo", "tree_plan", "plan", null, {
    requestId: "uid",
    affectedIds: ["offscreen", "a"],
  }),
  change("tree", "tree.node.delete", "tree_node", "folder", null, {
    id: "folder",
    deletedIds: ["folder", "a"],
  }),
  change("mount", "file.import", "scene", "a", "a", {
    sceneId: "a",
    charCount: 3,
  }),
  change("editor", "scene-body.save", "scene", "a", "a", {
    sceneId: "a",
    foreshadowRootIds: [],
  }),
  change("editor", "doc.step", "scene", "a", "a", {
    steps: [{ stepType: "replace", from: 1, to: 2 }],
  }),
  change("editor", "scene.content_update", "tree_batch", "a", "a", {
    fields: ["content"],
    before: { content: "" },
    after: { content: "{}" },
  }),
  change("grid", "tree.aiReorganize", "tree_batch", "trace", null, {
    requestId: "uid",
    model: "model",
    traceId: "trace",
    createdIds: ["offscreen"],
    updatedIds: ["a"],
    redo: false,
  }),
  change("grid", "tree.aiScaffold", "tree_batch", "trace", null, {
    requestId: "uid",
    model: "model",
    traceId: "trace",
    createdIds: ["a"],
    updatedIds: [],
    redo: true,
  }),
  change("revision", "content.restore", "scene", "a", "a", {
    sceneId: "a",
    revisionId: "rev",
    safetyRevisionId: "safe",
    version: 7,
  }),
  change("event", "chronicle.bulk", "chronicle_bulk", "journal", null, {
    sceneIds: ["a", "offscreen"],
    eventIds: [],
    relatedEventIds: [],
    operations: ["a", "offscreen"].map((sceneId) => ({
      kind: "sceneClearDate",
      sceneId,
      baseUpdatedAt: "2026-12-15T00:00:00Z",
    })),
  }),
  change(
    "narrative",
    "narrative.commit.apply",
    "narrative_apply_commit",
    "commit",
    null,
    {
      commitId: "commit",
      requestId: "apply",
      planDigest: "digest",
      entityIds: ["a"],
      entityBindings: { plotThreadBindings: {}, foreshadowBindings: {} },
    },
  ),
  change(
    "narrative",
    "narrative.commit.redo",
    "narrative_apply_commit",
    "commit",
    null,
    {
      commitId: "commit",
      requestId: "redo",
      applyRequestId: "apply",
      restored: [
        { entityKind: "temporal_scene_chronicle", entityId: "a", version: 7 },
      ],
    },
  ),
])("$domain / $opType の対象と表示中の場面の積だけを読む", async (event) => {
  vi.spyOn(useTreeStore.getState(), "reloadTreeOrThrow").mockResolvedValue();
  listen();
  card("a");
  card("b");
  await flush();
  await processExternalEventsForTest([event], "p");
  await flush();
  expect(read.mock.calls.slice(1)).toEqual([[["a"]]]);
  expect(receive.mock.calls.slice(1)).toEqual([[rows(["a"])]]);
});

it.each([
  change(
    "revision",
    "project.snapshot.restore",
    "project_snapshot",
    "snapshot",
    null,
    {
      snapshotId: "snapshot",
      requestId: "restore",
      scopes: ["body"],
    },
  ),
  change("codex", "codex.renamePropagate", "codex_entry", "entry", null, {
    entryId: "entry",
    oldName: "old",
    newName: "new",
    applied: 2,
  }),
  change("codex", "codex.renameUndo", "codex_rename", "entry", null, {
    requestId: "undo",
    updateCount: 2,
  }),
  change(
    "narrative",
    "narrative.commit.undo",
    "narrative_apply_commit",
    "commit",
    null,
    {
      commitId: "commit",
      requestId: "undo",
      applyRequestId: "apply",
    },
  ),
  change("tree", "tree.node.delete", "tree_node", "folder", null, {
    id: "folder",
  }),
])("場面を特定できない $opType は見えている全件を一組で読む", async (event) => {
  vi.spyOn(useCodexStore.getState(), "loadEntries").mockResolvedValue();
  listen();
  card("a");
  card("b");
  card("hidden").show(false);
  await flush();
  await processExternalEventsForTest([event], "p");
  await flush();
  expect(read.mock.calls.slice(1)).toEqual([[["a", "b"]]]);
});

it("同じ組の本文保存と Undo の重複を除き、表示していない ID は読まない", async () => {
  listen();
  card("a");
  card("b");
  card("c");
  await flush();
  const save = change("editor", "scene-body.save", "scene", "a", "a", {
    sceneId: "a",
    foreshadowRootIds: [],
  });
  const undo = change("tree", "tree.aiPlanUndo", "tree_plan", "plan", null, {
    requestId: "undo",
    affectedIds: ["a", "b", "offscreen"],
  });
  await processExternalEventsForTest(
    [save, { ...undo, id: 2, sequence: 2, eventUid: "undo" }],
    "p",
  );
  await flush();
  expect(read.mock.calls.slice(1)).toEqual([[["a", "b"]]]);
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

it("休眠の監視も受け手がいる間に限る", () => {
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
  card("a");
  expect(observe).not.toHaveBeenCalled();
  const stop = listen();
  expect(observe).toHaveBeenCalledOnce();
  disconnect.mockClear();
  stop();
  expect(disconnect.mock.contexts).toContain(observe.mock.contexts[0]);
});

it("優先の同期確認でも別の作品・世代の登録を拾わない", async () => {
  listen();
  card("a", 2);
  expect(await refreshBeatRowFirst("a")).toBeUndefined();
  publishCurrentProjectId("other");
  card("b");
  expect(await refreshBeatRowFirst("b")).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it("同時の優先指定をまとめ、失敗したら全員に undefined を返し次の指定で読み直す", async () => {
  listen();
  card("a");
  await flush();
  read.mockClear().mockRejectedValueOnce(new Error("read failed"));
  receive.mockClear();
  const requests = [refreshBeatRowFirst("a"), refreshBeatRowFirst("a")];
  expect(await Promise.all(requests)).toEqual([undefined, undefined]);
  expect(read).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  expect(await refreshBeatRowFirst("a")).toEqual(rows(["a"]).get("a"));
  expect(read).toHaveBeenCalledTimes(2);
  expect(receive).toHaveBeenCalledOnce();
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

it("同じ受け手を 2 回登録して古い解除を呼んでも、新しい登録は有効なまま", async () => {
  const first = registerBeatRowReceiver(receive);
  listen();
  first();
  card("a");
  await flush();
  expect(read).toHaveBeenCalledOnce();
  expect(receive).toHaveBeenCalledWith(rows(["a"]));
});
