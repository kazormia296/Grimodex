import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import { applyEntityTagChange } from "./entityTagChanges";
import { listEntryTags, setEntryTags } from "./tagApi";

vi.mock("./tagApi", () => ({
  listEntryTags: vi.fn(async () => []),
  listSnippetEntryTags: vi.fn(async () => []),
  setEntryTags: vi.fn(),
  setSnippetEntryTags: vi.fn(),
}));

describe("applyEntityTagChange", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishCurrentProjectId("project-1");
  });

  it("操作の時点の project に書き、lifecycle は読みと書きの完了を待つ", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(listEntryTags).mockImplementationOnce(async () => {
      await held;
      return [];
    });
    const run = applyEntityTagChange("codex", "e1", { add: ["t1"] });
    let drained = false;
    const drain = awaitPendingEditorWrites().then(() => {
      drained = true;
    });
    publishCurrentProjectId("project-2");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drained).toBe(false);
    release();
    await Promise.all([run, drain]);
    expect(setEntryTags).toHaveBeenCalledWith("e1", ["t1"], {
      projectId: "project-1",
    });
  });

  it("読みと保存の間に他所が同じ追加を済ませたら版も取り消しも引き取らない", async () => {
    vi.mocked(listEntryTags)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "t1" } as never]);
    vi.mocked(setEntryTags).mockResolvedValueOnce(undefined);
    const onWritten = vi.fn();
    const result = await applyEntityTagChange(
      "codex",
      "e1",
      { add: ["t1"] },
      onWritten,
    );
    expect(result).toMatchObject({
      added: [],
      removed: [],
      tags: [{ id: "t1" }],
    });
    expect(onWritten).not.toHaveBeenCalled();
  });

  it("保存後に一覧を読めなくても、後続の保存より前に書いた版を伝える", async () => {
    vi.mocked(listEntryTags)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("read failed"));
    vi.mocked(setEntryTags).mockResolvedValueOnce(4);
    const onWritten = vi.fn();
    await applyEntityTagChange("codex", "e1", { add: ["t1"] }, onWritten);
    expect(onWritten).toHaveBeenCalledExactlyOnceWith(4, null);
  });

  it("先の操作の結果に、次の操作を当てはめる", async () => {
    const stored: string[] = [];
    vi.mocked(listEntryTags).mockImplementation(async () =>
      stored.map((id) => ({ id }) as never),
    );
    vi.mocked(setEntryTags).mockImplementation(async (_id, ids) => {
      stored.splice(0, stored.length, ...ids);
      return stored.length;
    });
    await Promise.all([
      applyEntityTagChange("codex", "e1", { add: ["t1"] }),
      applyEntityTagChange("codex", "e1", { add: ["t2"] }),
    ]);
    expect(stored).toEqual(["t1", "t2"]);
  });
});
