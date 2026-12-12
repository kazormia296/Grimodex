import { describe, it, expect, vi, beforeEach } from "vitest";

const { updateCodexEntryMock } = vi.hoisted(() => ({
  updateCodexEntryMock: vi.fn(),
}));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, updateCodexEntry: updateCodexEntryMock };
});
vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
}));
vi.mock(
  "@/application/project/currentProjectAuthority",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/application/project/currentProjectAuthority")
      >();
    return {
      ...actual,
      getCurrentProjectId: () => "proj-1",
    };
  },
);

import { useCodexStore, setCodexEditConflictHandler } from "./codexStore";
import { CodexVersionConflictError } from "./occ";
import { captureMutationAuthority } from "@/features/concurrency/mutationAuthority";

beforeEach(() => {
  updateCodexEntryMock.mockReset();
  setCodexEditConflictHandler(() => {}); // reset to no-op between tests
  useCodexStore.setState({
    selectedEntry: null,
    entries: [
      {
        id: "e1",
        version: 5,
        content: "old",
        name: "n",
      } as never,
    ],
  });
});

describe("codexStore.updateText OCC", () => {
  it("before.version を baseVersion として updateCodexEntry に渡す", async () => {
    updateCodexEntryMock.mockResolvedValueOnce({
      id: "e1",
      version: 6,
      content: "new",
    });
    await expect(
      useCodexStore.getState().updateText("e1", { content: "new" }),
    ).resolves.toEqual({ persisted: true, version: 6 });
    expect(updateCodexEntryMock).toHaveBeenCalledWith(
      "proj-1",
      "e1",
      { content: "new" },
      { baseVersion: 5 },
    );
  });

  it.each([false, true])(
    "所有者が替わった後の保存結果や競合は新しい同一 ID に適用しない (競合=%s)",
    async (conflict) => {
      let project = "p";
      const authority = captureMutationAuthority(project, () => project);
      const handler = vi.fn();
      setCodexEditConflictHandler(handler);
      updateCodexEntryMock.mockImplementationOnce(async () => {
        project = "q";
        if (conflict) throw new CodexVersionConflictError("e1");
        return { id: "e1", projectId: "p", version: 6, summary: "B" };
      });
      const result = await useCodexStore
        .getState()
        .updateText("e1", { summary: "B" }, { authority, baseVersion: 5 });
      expect(result.persisted).toBe(!conflict);
      expect(handler).not.toHaveBeenCalled();
      expect(useCodexStore.getState().entries[0].version).toBe(5);
      await useCodexStore
        .getState()
        .updateText("e1", { summary: "C" }, { authority, baseVersion: 6 });
      expect(updateCodexEntryMock).toHaveBeenCalledTimes(1);
    },
  );

  it("成功時は store の該当 entry を更新する", async () => {
    updateCodexEntryMock.mockResolvedValueOnce({
      id: "e1",
      version: 6,
      content: "new",
    });
    await useCodexStore.getState().updateText("e1", { content: "new" });
    expect(useCodexStore.getState().entries[0].content).toBe("new");
  });

  it("editor が渡した loadedVersion を store 内の行より優先する", async () => {
    updateCodexEntryMock.mockResolvedValueOnce({
      id: "e1",
      version: 4,
      content: "new",
    });

    await useCodexStore
      .getState()
      .updateText("e1", { content: "new" }, { baseVersion: 3 });

    expect(updateCodexEntryMock).toHaveBeenCalledWith(
      "proj-1",
      "e1",
      { content: "new" },
      { baseVersion: 3 },
    );
  });

  it("filtered-out selectedEntry の version と更新結果を使う", async () => {
    useCodexStore.setState({
      entries: [],
      selectedEntry: {
        id: "e1",
        version: 5,
        summary: "old",
        name: "n",
      } as never,
    });
    updateCodexEntryMock.mockResolvedValueOnce({
      id: "e1",
      version: 6,
      summary: "new",
      name: "n",
    });

    await useCodexStore.getState().updateText("e1", { summary: "new" });

    expect(updateCodexEntryMock).toHaveBeenCalledWith(
      "proj-1",
      "e1",
      { summary: "new" },
      { baseVersion: 5 },
    );
    expect(useCodexStore.getState().selectedEntry?.summary).toBe("new");
  });

  it("衝突時は store を上書きせず conflict handler を entryId 付きで呼ぶ", async () => {
    updateCodexEntryMock.mockRejectedValueOnce(
      new CodexVersionConflictError("e1"),
    );
    const handler = vi.fn();
    setCodexEditConflictHandler(handler);
    await expect(
      useCodexStore.getState().updateText("e1", { content: "new" }),
    ).resolves.toEqual({
      persisted: false,
      cause: new CodexVersionConflictError("e1"),
    });
    expect(handler).toHaveBeenCalledWith("e1");
    expect(useCodexStore.getState().entries[0].content).toBe("old"); // 非破壊
  });
});
