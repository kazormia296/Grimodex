import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import type { EditorSticky } from "./editorStickyTypes";
import {
  createOwnerStickyMemory,
  snippetStickyKeys,
  toDatabaseTreeKey,
  treeStickyKeys,
} from "./ownerStickyMemory";

const h = vi.hoisted(() => ({
  rows: new Map<string, unknown>(),
  order: [] as string[],
  projectId: "p1",
  list: vi.fn(),
  create: vi.fn(),
  settle: vi.fn(async () => undefined),
  reload: vi.fn(async () => undefined),
  toast: vi.fn(),
}));

vi.mock("./editorStickyApi", () => ({
  listEditorStickies: h.list,
  createEditorSticky: h.create,
}));
vi.mock("./editorStickyStore", () => ({
  settleEditorStickyMutations: h.settle,
  reloadLoadedEditorStickies: h.reload,
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => h.projectId,
  subscribeCurrentProjectChange: () => () => false,
}));
vi.mock("sonner", () => ({ toast: { error: h.toast } }));

const sticky = (
  id: string,
  documentKey: DocumentKey,
  body = id,
): EditorSticky => ({
  id,
  projectId: "p1",
  documentKey,
  body,
  paletteId: "palette",
  colorSlot: 2,
  inlineOffset: 10,
  blockOffset: 20,
  zIndex: 3,
  version: 5,
  createdAt: "2026-01-01 00:00:00",
  updatedAt: "2026-01-01 00:00:00",
});
const put = (row: EditorSticky) => h.rows.set(row.id, row);
const at = (key: DocumentKey) =>
  ([...h.rows.values()] as EditorSticky[]).filter(
    (row) => encodeDocumentKey(row.documentKey) === encodeDocumentKey(key),
  );
/** 持ち主の削除の cascade。 */
const dropOwner = () => h.rows.clear();

const databaseKey: DocumentKey = {
  kind: "tree",
  id: "scene-1",
  storage: "database",
};
const fileKey: DocumentKey = { kind: "tree", id: "scene-1", storage: "file" };
const snippetKey: DocumentKey = { kind: "snippet", id: "snippet-1" };

beforeEach(() => {
  vi.clearAllMocks();
  h.rows.clear();
  h.order.length = 0;
  h.projectId = "p1";
  h.list.mockImplementation(async (_project: string, key: DocumentKey) =>
    at(key),
  );
  h.create.mockImplementation(async (input: EditorSticky) => {
    h.order.push(input.id);
    put(sticky(input.id, input.documentKey, input.body));
    return input;
  });
});

describe("createOwnerStickyMemory", () => {
  it("hands out what it read before the delete, and nothing when the read failed", async () => {
    put(sticky("a", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    expect(memory.captured("snippet-1")).toEqual([]);

    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    dropOwner();
    expect(memory.captured("snippet-1")).toEqual([sticky("a", snippetKey)]);

    h.list.mockRejectedValueOnce(new Error("unreadable"));
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    expect(memory.captured("snippet-1")).toEqual([]);
  });

  it("re-creates the deleted owner's stickies with the same ids and fields", async () => {
    put(sticky("b", snippetKey, "second"));
    put(sticky("a", snippetKey, "first"));
    const memory = createOwnerStickyMemory("p1");

    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    expect(h.settle).toHaveBeenCalledWith("p1", snippetKey);
    dropOwner();
    await memory.restore("snippet-1");

    expect(h.order).toEqual(["b", "a"]);
    expect(h.create).toHaveBeenCalledWith({
      projectId: "p1",
      documentKey: snippetKey,
      id: "b",
      previousVersion: 5,
      body: "second",
      paletteId: "palette",
      colorSlot: 2,
      inlineOffset: 10,
      blockOffset: 20,
      zIndex: 3,
    });
    expect(h.reload).toHaveBeenCalledWith("p1", snippetKey);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("削除時の付箋を控えと取り消しに使う", async () => {
    const key: DocumentKey = { kind: "codex", id: "entry", phaseId: "phase" };
    put(sticky("a", key, "準備時"));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("entry", [key]);
    dropOwner();
    const deleted = [sticky("a", key, "削除時")];
    memory.rememberDeleted("entry", deleted);
    expect(memory.captured("entry")).toEqual(deleted);
    await memory.restore("entry");
    expect(at(key)).toEqual(deleted);
    dropOwner();
    memory.rememberDeleted("entry", []);
    await memory.restore("entry");
    expect(at(key)).toEqual([]);
    expect(h.reload).toHaveBeenCalledTimes(2);
  });

  it("読めない付箋の印がある時は、読めた分を作って知らせる", async () => {
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    memory.rememberDeleted("snippet-1", [sticky("a", snippetKey)], true);

    await memory.restore("snippet-1");

    expect(h.order).toEqual(["a"]);
    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it("creates only the missing ones", async () => {
    put(sticky("a", snippetKey));
    put(sticky("b", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    h.rows.delete("b");

    await memory.restore("snippet-1");

    expect(h.order).toEqual(["b"]);
  });

  it("reloads every captured document even when it had no sticky", async () => {
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("scene-1", treeStickyKeys("scene-1"));

    await memory.restore("scene-1");

    expect(h.create).not.toHaveBeenCalled();
    expect(h.reload.mock.calls).toEqual([
      ["p1", databaseKey],
      ["p1", fileKey],
    ]);
  });

  it("moves file stickies to the database body when the file link was dropped", async () => {
    put(sticky("on-file", fileKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("scene-1", treeStickyKeys("scene-1"));
    dropOwner();

    await memory.restore("scene-1", toDatabaseTreeKey);

    expect(at(databaseKey).map((row) => row.id)).toEqual(["on-file"]);
    expect(at(fileKey)).toEqual([]);
    // 移した元の一覧も読み直す。
    expect(h.reload).toHaveBeenCalledWith("p1", fileKey);
  });

  it("reads the latest stickies on every capture", async () => {
    put(sticky("old", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    dropOwner();
    put(sticky("new", snippetKey));
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    dropOwner();

    await memory.restore("snippet-1");

    expect(h.order).toEqual(["new"]);
  });

  it("does not bring back an older list when the latest read failed, and says so", async () => {
    put(sticky("old", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    h.list.mockRejectedValueOnce(new Error("read failed"));
    await expect(
      memory.capture("snippet-1", snippetStickyKeys("snippet-1")),
    ).resolves.toBeUndefined();
    dropOwner();

    await memory.restore("snippet-1");

    expect(h.create).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it("reports a failed key list without throwing", async () => {
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("codex-1", Promise.reject(new Error("no phases")));

    await expect(memory.restore("codex-1")).resolves.toBeUndefined();

    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it("keeps going when one sticky cannot be re-created", async () => {
    put(sticky("a", snippetKey));
    put(sticky("b", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    dropOwner();
    h.create.mockRejectedValueOnce(new Error("refused"));

    await expect(memory.restore("snippet-1")).resolves.toBeUndefined();

    expect(h.order).toEqual(["b"]);
    expect(h.toast).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an owner it never read, or after a project switch", async () => {
    put(sticky("a", snippetKey));
    const memory = createOwnerStickyMemory("p1");
    await memory.restore("snippet-1");
    await memory.capture("snippet-1", snippetStickyKeys("snippet-1"));
    dropOwner();
    h.projectId = "p2";

    await memory.restore("snippet-1");

    expect(h.create).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });
});

describe("changedSinceCapture", () => {
  const keys = treeStickyKeys("scene-1");

  it("is true only for a sticky added or rewritten after the capture", async () => {
    const memory = createOwnerStickyMemory("p1");
    put(sticky("a", databaseKey));
    put(sticky("b", fileKey));
    await memory.capture("scene-1", keys);
    const changed = () => memory.changedSinceCapture("scene-1", keys);

    expect(await changed()).toBe(false);
    // 場所だけの変更と、利用者が消した分は数えない。
    put({ ...sticky("a", databaseKey), inlineOffset: 99 });
    h.rows.delete("b");
    expect(await changed()).toBe(false);
    // 戻した時に key が移っても同じ付箋。
    put(sticky("b", databaseKey));
    expect(await changed()).toBe(false);

    put(sticky("a", databaseKey, "rewritten"));
    expect(await changed()).toBe(true);
    put(sticky("a", databaseKey));
    put(sticky("c", databaseKey));
    expect(await changed()).toBe(true);
  });

  it("throws when the stickies cannot be read", async () => {
    const memory = createOwnerStickyMemory("p1");
    await memory.capture("scene-1", keys);
    h.list.mockRejectedValueOnce(new Error("unreadable"));

    await expect(memory.changedSinceCapture("scene-1", keys)).rejects.toThrow(
      "unreadable",
    );
  });
});
