// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { collectQuiescenceProviderRecovery } from "@/lib/quiescenceProviders";
import { _resetProjectMetadataWritesForTests } from "../hooks/projectMetadataWriteQueue";
import { ProjectCategory } from "./ProjectCategory";

const mock = vi.hoisted(() => ({
  project: {
    id: "p",
    language: "ja",
    title: "元の題",
    pov: "First person",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  patch: vi.fn(),
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => [{ ...mock.project }] }),
    }),
  },
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: async (cmd: string, args: { payload: unknown }) => {
    if (cmd === "project_patch") return mock.patch(args.payload);
    if (cmd !== "fts_rebuild_en") throw new Error(cmd);
  },
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
  useCurrentProjectId: () => "p",
  useProjectStore: {
    getState: () => ({
      currentProjectId: "p",
      projects: [],
      refreshProjects: async () => {},
    }),
  },
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: () => null,
}));
vi.mock("@/features/codex/phaseStore", () => ({ usePhaseStore: {} }));
vi.mock("@/features/semantic-search/reindexActions", () => ({
  notifyLanguageChangedReindex: vi.fn(),
}));
vi.mock("./SceneScopeDefaultSection", () => ({
  SceneScopeDefaultSection: () => null,
}));
vi.mock("./TimelapseSettings", () => ({ TimelapseSettings: () => null }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(toast.error).mockClear();
  Object.assign(mock.project, {
    title: "元の題",
    pov: "First person",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  mock.patch.mockReset().mockImplementation(async ({ patch, updatedAt }) => {
    // 空文字を拒否する保存先でも、途中入力は送らずに作品を切り替えられる。
    if (patch.title === "")
      throw new Error("domain write patch.title must not be empty");
    Object.assign(mock.project, patch, { updatedAt });
    return { ...mock.project };
  });
});
afterEach(() => {
  cleanup();
  _resetProjectMetadataWritesForTests();
  vi.useRealTimers();
});

async function openProject() {
  const pane = render(<ProjectCategory />);
  await act(async () => {});
  const title = pane.getByDisplayValue("元の題") as HTMLInputElement;
  return { ...pane, title };
}
const waitForSave = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(301);
  });

it("空のまま欄を離れると最後に保存した作品名に戻る", async () => {
  const { title } = await openProject();
  fireEvent.change(title, { target: { value: "保存した題" } });
  await waitForSave();
  fireEvent.change(title, { target: { value: "" } });
  await waitForSave();
  expect(title.value).toBe("");
  fireEvent.blur(title);
  expect(title.value).toBe("保存した題");
  expect(mock.patch).toHaveBeenCalledOnce();
});

it("空の途中入力を取り消しても、失敗した下書きとほかの欄の再試行を失わない", async () => {
  const { title, getByDisplayValue, unmount } = await openProject();
  mock.patch.mockRejectedValueOnce(new Error("disk full"));
  fireEvent.change(title, { target: { value: "下書き" } });
  fireEvent.change(
    getByDisplayValue(i18next.t("settings.project.firstPerson")),
    { target: { value: "Second person" } },
  );
  await waitForSave();
  fireEvent.change(title, { target: { value: "" } });
  await waitForSave();
  fireEvent.blur(title);
  expect(title.value).toBe("下書き");
  unmount();
  await flushStrictQuiescence();
  expect(mock.patch).toHaveBeenCalledTimes(2);
  expect(mock.patch.mock.calls[1][0].patch).toEqual({
    title: "下書き",
    pov: "Second person",
  });
});

it.each([false, true])(
  "作品名の連続入力中に一度だけ保存が競合しても、続きを書けば全文が残る（競合: %s）",
  async (conflict) => {
    const { title, queryByText } = await openProject();
    if (conflict)
      mock.patch.mockRejectedValueOnce(new Error("PROJECT_VERSION_MISMATCH"));
    fireEvent.change(title, { target: { value: "A" } });
    fireEvent.change(title, { target: { value: title.value + "B" } });
    await waitForSave();
    expect(mock.patch.mock.calls[0][0].patch.title).toBe("AB");
    const afterSave = title.value;
    if (conflict) {
      expect(mock.project.title).toBe("元の題");
      expect(toast.error).toHaveBeenCalledWith(i18next.t("common.saveFailed"));
      expect(queryByText(i18next.t("editor.status.unsaved"))).toBeVisible();
      mock.project.updatedAt = "2099-01-01T00:00:00.000Z";
    }
    const baseUpdatedAt = mock.project.updatedAt;
    fireEvent.change(title, { target: { value: title.value + "C" } });
    await waitForSave();
    expect({ afterSave, saved: mock.project.title }).toEqual({
      afterSave: "AB",
      saved: "ABC",
    });
    expect(mock.patch).toHaveBeenCalledTimes(2);
    expect(mock.patch.mock.calls[1][0].baseUpdatedAt).toBe(baseUpdatedAt);
    expect(queryByText(i18next.t("editor.status.unsaved"))).toBeNull();
  },
);

it.each(["新しい題", ""])(
  "題を『%s』にして設定を閉じても、作品切替前の保存を妨げない",
  async (next) => {
    const pane = await openProject();
    fireEvent.change(pane.title, { target: { value: next } });
    await waitForSave();
    const shown = pane.title.value;
    expect(collectQuiescenceProviderRecovery()).not.toContainEqual(
      expect.objectContaining({ field: "title", value: "" }),
    );
    pane.unmount();
    const status = await flushStrictQuiescence().then(
      () => "ok",
      (error: Error) => error.message,
    );
    const writes = mock.patch.mock.calls.map(([p]) => p.patch.title);
    expect(status, JSON.stringify({ shown, writes })).toBe("ok");
    expect(writes).toEqual(next ? [next] : []);
    expect(mock.project.title).toBe(next || "元の題");
  },
);
