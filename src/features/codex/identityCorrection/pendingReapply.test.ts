import { beforeEach, describe, expect, it, vi } from "vitest";

const { store, getProjectSetting, setProjectSetting, deleteProjectSetting } =
  vi.hoisted(() => {
    const store = new Map<string, string>();
    return {
      store,
      getProjectSetting: vi.fn(
        async (projectId: string, key: string) =>
          store.get(`${projectId}\u0000${key}`) ?? null,
      ),
      setProjectSetting: vi.fn(
        async (projectId: string, key: string, value: string) => {
          store.set(`${projectId}\u0000${key}`, value);
        },
      ),
      deleteProjectSetting: vi.fn(async (projectId: string, key: string) => {
        store.delete(`${projectId}\u0000${key}`);
      }),
    };
  });

vi.mock("@/features/settings/api", () => ({
  getProjectSetting,
  setProjectSetting,
  deleteProjectSetting,
}));

import {
  addPendingReapply,
  listPendingReapply,
  removePendingReapply,
} from "./pendingReapply";
import { CODEX_PENDING_REAPPLY_SETTING_KEY } from "./pendingReapplyKey";

const KEY = CODEX_PENDING_REAPPLY_SETTING_KEY;

describe("当て直しが済んでいない版の控え", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
  });

  it("ID と種類だけを JSON の配列で作品設定に置き、同じ ID は 1 回しか足さない", async () => {
    await addPendingReapply("p1", "rev-a", "retire");
    await addPendingReapply("p1", "rev-b", "learn");
    await addPendingReapply("p1", "rev-a", "retire");
    expect(store.get(`p1\u0000${KEY}`)).toBe(
      JSON.stringify([
        { id: "rev-a", kind: "retire" },
        { id: "rev-b", kind: "learn" },
      ]),
    );
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "learn" },
    ]);
  });

  it("文字列だけの古い形は撤回の控えとして読み、種類が不明なものも撤回として読む", async () => {
    store.set(
      `p1\u0000${KEY}`,
      JSON.stringify(["rev-a", { id: "rev-b" }, { id: "rev-c", kind: "x" }]),
    );
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "retire" },
      { id: "rev-c", kind: "retire" },
    ]);
  });

  it("作品ごとに分け、別の作品の分は読まない", async () => {
    await addPendingReapply("p1", "rev-a", "retire");
    await addPendingReapply("p2", "rev-z", "retire");
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
    ]);
    expect(await listPendingReapply("p2")).toEqual([
      { id: "rev-z", kind: "retire" },
    ]);
    expect(await listPendingReapply("p3")).toEqual([]);
  });

  it("成功した版を消し、最後の 1 件を消したら設定ごと消す", async () => {
    await addPendingReapply("p1", "rev-a", "retire");
    await addPendingReapply("p1", "rev-b", "retire");
    await removePendingReapply("p1", "rev-a");
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-b", kind: "retire" },
    ]);
    await removePendingReapply("p1", "rev-b");
    expect(store.has(`p1\u0000${KEY}`)).toBe(false);
    expect(deleteProjectSetting).toHaveBeenCalledWith("p1", KEY);
    // 無い ID を消しても何も書かない。
    setProjectSetting.mockClear();
    deleteProjectSetting.mockClear();
    await removePendingReapply("p1", "rev-none");
    expect(setProjectSetting).not.toHaveBeenCalled();
    expect(deleteProjectSetting).not.toHaveBeenCalled();
  });

  it("壊れた値や文字列以外は空として読み、続けて足せる", async () => {
    store.set(`p1\u0000${KEY}`, "{not json");
    expect(await listPendingReapply("p1")).toEqual([]);
    store.set(`p1\u0000${KEY}`, JSON.stringify({ a: 1 }));
    expect(await listPendingReapply("p1")).toEqual([]);
    store.set(
      `p1\u0000${KEY}`,
      JSON.stringify(["rev-a", 3, "", null, "rev-a"]),
    );
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
    ]);
    await addPendingReapply("p1", "rev-b", "retire");
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-b", kind: "retire" },
    ]);
  });

  it("上限を超えたら古い方から捨てる", async () => {
    const ids = Array.from({ length: 64 }, (_, index) => `rev-${index}`);
    store.set(`p1\u0000${KEY}`, JSON.stringify(ids));
    await addPendingReapply("p1", "rev-new", "retire");
    const after = await listPendingReapply("p1");
    expect(after).toHaveLength(64);
    expect(after[0]).toEqual({ id: "rev-1", kind: "retire" });
    expect(after.at(-1)).toEqual({ id: "rev-new", kind: "retire" });
  });

  it("同時に呼んでも、読んで書く間に別の更新が挟まらず、全部残る", async () => {
    await Promise.all([
      addPendingReapply("p1", "rev-a", "retire"),
      addPendingReapply("p1", "rev-b", "retire"),
      addPendingReapply("p1", "rev-c", "retire"),
      removePendingReapply("p1", "rev-b"),
    ]);
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-a", kind: "retire" },
      { id: "rev-c", kind: "retire" },
    ]);
  });

  it("書き込みが失敗しても、次の呼び出しは止まらない", async () => {
    setProjectSetting.mockRejectedValueOnce(new Error("disk"));
    await expect(addPendingReapply("p1", "rev-a", "retire")).rejects.toThrow(
      "disk",
    );
    await addPendingReapply("p1", "rev-b", "retire");
    expect(await listPendingReapply("p1")).toEqual([
      { id: "rev-b", kind: "retire" },
    ]);
  });
});
