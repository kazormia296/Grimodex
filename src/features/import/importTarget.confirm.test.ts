import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  createNewProject: vi.fn(),
  blockIfUnlicensed: vi.fn(() => false),
  guardInlineAiBeforeLeave: vi.fn(() => false),
}));
vi.mock("@/features/editor/inlineAi/pendingGuard", () => ({
  guardInlineAiBeforeLeave: h.guardInlineAiBeforeLeave,
}));
vi.mock("@/features/project/projectStore", async () => ({
  ...(await import("@/application/project/currentProjectAuthority")),
  getCurrentProjectLanguage: () => "ja",
  useProjectStore: {
    getState: () => ({
      createNewProject: h.createNewProject,
      projects: [{ id: "before", title: "前の作品" }],
    }),
  },
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: h.blockIfUnlicensed,
  LICENSE_WRITE_RESTRICTED_ERROR: "license",
}));

import { useChatStopConfirmStore } from "@/application/lifecycle/chatStopConfirm";
import { ProjectCreateDeclinedError } from "@/features/project/projectCreateConfirm";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { prepareImportTarget } from "./importTarget";

const stop = vi.fn();

describe("新しい作品への取り込みの前の、生成中の応答の確認", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishCurrentProjectId("before");
    h.createNewProject.mockImplementation(async () => {
      publishCurrentProjectId("created");
      return { id: "created", title: "A" };
    });
    h.blockIfUnlicensed.mockReturnValue(false);
    h.guardInlineAiBeforeLeave.mockReturnValue(false);
    registerActiveTurnStopper({ isActive: () => true, stop });
  });
  afterEach(() => {
    useChatStopConfirmStore.getState().request?.answer(false);
    registerActiveTurnStopper({ isActive: () => false, stop: vi.fn() });
  });

  it("断ると応答を止めず、作品も作らない", async () => {
    const prepared = prepareImportTarget("newProject", { title: "A" });
    const request = useChatStopConfirmStore.getState().request;
    expect(request?.kind).toBe("switch");
    expect(h.createNewProject).not.toHaveBeenCalled();
    request?.answer(false);
    await expect(prepared).rejects.toBeInstanceOf(ProjectCreateDeclinedError);
    expect(h.createNewProject).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("了承すると止めてから作る", async () => {
    const prepared = prepareImportTarget("newProject", { title: "A" });
    useChatStopConfirmStore.getState().request?.answer(true);
    await prepared;
    expect(stop).toHaveBeenCalledExactlyOnceWith("project_switch");
    expect(h.createNewProject).toHaveBeenCalledOnce();
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
      h.createNewProject.mock.invocationCallOrder[0]!,
    );
  });

  it("了承の直後に別の回が始まったら作らない", async () => {
    let generation = 1;
    registerActiveTurnStopper({
      isActive: () => true,
      scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
      stop,
    });
    const prepared = prepareImportTarget("newProject", { title: "A" });
    useChatStopConfirmStore.getState().request?.answer(true);
    generation++;
    await expect(prepared).rejects.toBeInstanceOf(ProjectCreateDeclinedError);
    expect(h.createNewProject).not.toHaveBeenCalled();
  });

  it("作品ができても切り替わらなければ、取り込みへ進まない", async () => {
    registerActiveTurnStopper({ isActive: () => false, stop });
    h.createNewProject.mockResolvedValue({ id: "created", title: "A" });
    await expect(
      prepareImportTarget("newProject", { title: "A" }),
    ).rejects.toMatchObject({
      name: "ImportProjectNotOpenedError",
      title: "A",
    });
  });

  it("今の作品への取り込みは最初の await より前の作品を返す", async () => {
    const prepared = prepareImportTarget("currentProject", { title: "A" });
    publishCurrentProjectId("after");
    await expect(prepared).resolves.toEqual({
      projectId: "before",
      language: "ja",
      workspace: null,
      title: "前の作品",
    });
  });

  it("今の作品への取り込みでは確認しない", async () => {
    await prepareImportTarget("currentProject", { title: "A" });
    expect(useChatStopConfirmStore.getState().request).toBeNull();
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "提案の差分が未確定なら、応答を止めず作品も作らない（応答中: %s）",
    async (active) => {
      registerActiveTurnStopper({ isActive: () => active, stop });
      h.guardInlineAiBeforeLeave.mockReturnValue(true);
      await expect(
        prepareImportTarget("newProject", { title: "A" }),
      ).rejects.toBeInstanceOf(ProjectCreateDeclinedError);
      expect(useChatStopConfirmStore.getState().request).toBeNull();
      expect(stop).not.toHaveBeenCalled();
      expect(h.createNewProject).not.toHaveBeenCalled();
    },
  );

  it("書込みが制限されている時は、応答を止める確認を出さない", async () => {
    h.blockIfUnlicensed.mockReturnValue(true);
    await expect(
      prepareImportTarget("newProject", { title: "A" }),
    ).rejects.toThrow("license");
    expect(useChatStopConfirmStore.getState().request).toBeNull();
    expect(h.createNewProject).not.toHaveBeenCalled();
  });
});
