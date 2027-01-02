import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  apply: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./applyScopeDefault", () => ({ applyScopeDefaultToScenes: h.apply }));
vi.mock("sonner", () => ({
  toast: { success: h.success, warning: h.warning, error: h.error },
}));
vi.mock("@/lib/i18n", () => ({
  default: {
    addResourceBundle: vi.fn(),
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${JSON.stringify(options)}` : key,
  },
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project-1",
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({ activeWorkspacePath: "/workspace" }),
  },
}));

import { applyScopeDefaultAfterImport } from "./importApply";

const destination = { projectId: "project-1", language: "ja", workspace: null };

describe("applyScopeDefaultAfterImport（SDEF/1 R14、A7）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing while the check is OFF: the imported Scenes stay unknown", async () => {
    await expect(
      applyScopeDefaultAfterImport(destination, false, ["s1", "s2"]),
    ).resolves.toBeNull();
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.success).not.toHaveBeenCalled();
  });

  it("切替後は選択がある時だけ中断し、別の作品には当てない", async () => {
    const previous = { ...destination, projectId: "previous" };
    await expect(
      applyScopeDefaultAfterImport(previous, false, ["s1"]),
    ).resolves.toBeNull();
    await expect(
      applyScopeDefaultAfterImport(previous, { expectedVersion: 5 }, ["s1"]),
    ).rejects.toMatchObject({ name: "ImportDestinationChangedError" });
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.error).not.toHaveBeenCalled();
  });

  it("loops the imported unknown Scenes when ON and shows a partial result", async () => {
    h.apply.mockResolvedValue({
      status: "done",
      applied: 1,
      skipped: 0,
      failed: 1,
    });
    await applyScopeDefaultAfterImport(destination, { expectedVersion: 5 }, [
      "s1",
      "s2",
    ]);
    expect(h.apply).toHaveBeenCalledWith({
      workspacePath: "/workspace",
      projectId: "project-1",
      sceneIds: ["s1", "s2"],
      target: "unknown",
      // The version of the default the import screen showed (P3-b).
      expectedVersion: 5,
    });
    expect(h.warning).toHaveBeenCalledWith(
      'settings.project.sceneScopeApplyResult:{"applied":1,"failed":1}',
    );
  });

  it("does not apply a default that changed after the screen showed it (P3-b)", async () => {
    h.apply.mockResolvedValue({ status: "default-changed" });
    await applyScopeDefaultAfterImport(destination, { expectedVersion: 5 }, [
      "s1",
    ]);
    expect(h.error).toHaveBeenCalledWith("import.sceneScopeApplyChanged");
    expect(h.success).not.toHaveBeenCalled();
  });
});
