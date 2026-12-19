// @vitest-environment happy-dom
// 執筆言語を英語に変える時の先読み（B3・D4）。読込が済むまで言語を適用も保存もしない。
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/features/settings/settingsStore";
import i18next from "@/lib/i18n";
import { loadRegisteredEnglishPrompts } from "@/prompts/englishLoaderPort";
import { scheduleProjectMetadataWrite } from "./projectMetadataWriteQueue";
import { useProjectSettings } from "./useProjectSettings";

const { toastError, storeState } = vi.hoisted(() => ({
  toastError: vi.fn(),
  storeState: { currentProjectId: "p1", canSchedule: true },
}));

vi.mock("sonner", () => ({ toast: { error: toastError } }));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(async (id: string) => ({
    id,
    language: "ja",
    aiPolicy: {},
    updatedAt: "2026-12-19T00:00:00Z",
  })),
}));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => storeState.currentProjectId,
  useProjectStore: {
    getState: () => ({
      projects: [],
      currentProjectId: storeState.currentProjectId,
    }),
    subscribe: () => () => {},
  },
}));
vi.mock("@/application/lifecycle/quiescenceLease", () => ({
  canScheduleQuiescenceMutation: () => storeState.canSchedule,
}));
vi.mock("./projectMetadataWriteQueue", () => ({
  scheduleAiPolicyChange: vi.fn(),
  scheduleProjectMetadataWrite: vi.fn(),
}));
vi.mock("@/prompts/englishLoaderPort", () => ({
  registerEnglishPromptLoader: vi.fn(),
  loadRegisteredEnglishPrompts: vi.fn(),
}));

/** 読込を、呼出し側が完了させられる約束にする。 */
function controllableLoad(): () => void {
  let finish: () => void = () => {};
  vi.mocked(loadRegisteredEnglishPrompts).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  return () => finish();
}

describe("執筆言語を英語に変える時の先読み（B3・D4）", () => {
  beforeEach(() => {
    // 未消費の once の値を次の試験へ残さないため、既定値へ戻す（mockReset）。
    vi.mocked(loadRegisteredEnglishPrompts).mockReset();
    vi.mocked(scheduleProjectMetadataWrite).mockReset();
    toastError.mockReset();
    useSettingsStore.setState({ projectLanguage: "ja" });
    storeState.currentProjectId = "p1";
    storeState.canSchedule = true;
  });

  it("B3: 先読みが済むまで、新しい言語を適用も保存もしない", async () => {
    const finishLoad = controllableLoad();
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "en");
    });
    expect(useSettingsStore.getState().projectLanguage).toBe("ja");
    expect(scheduleProjectMetadataWrite).not.toHaveBeenCalled();

    await act(async () => {
      finishLoad();
    });
    await waitFor(() =>
      expect(useSettingsStore.getState().projectLanguage).toBe("en"),
    );
    expect(scheduleProjectMetadataWrite).toHaveBeenCalledWith(
      expect.objectContaining({ field: "language", value: "en" }),
    );
  });

  it("B3b: 先読みが失敗したら言語は変えず、失敗を知らせる", async () => {
    vi.mocked(loadRegisteredEnglishPrompts).mockRejectedValueOnce(
      new Error("chunk"),
    );
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "en");
    });
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        i18next.t("chat.englishPromptsLanguageNotApplied"),
      ),
    );
    expect(useSettingsStore.getState().projectLanguage).toBe("ja");
    expect(scheduleProjectMetadataWrite).not.toHaveBeenCalled();
  });

  it("B3c: 読込の間に日本語へ戻したら、後から終わった英語は適用しない", async () => {
    const finishLoad = controllableLoad();
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "en");
    });
    act(() => {
      result.current.updateField("language", "ja");
    });
    await act(async () => {
      finishLoad();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useSettingsStore.getState().projectLanguage).toBe("ja");
    expect(scheduleProjectMetadataWrite).toHaveBeenCalledTimes(1);
    expect(scheduleProjectMetadataWrite).toHaveBeenCalledWith(
      expect.objectContaining({ field: "language", value: "ja" }),
    );
  });

  it("B3d: 読込の間に作品が替わったら、英語は適用せず知らせる", async () => {
    const finishLoad = controllableLoad();
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "en");
    });
    storeState.currentProjectId = "p2";
    await act(async () => {
      finishLoad();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toastError).toHaveBeenCalledWith(
      i18next.t("chat.projectLanguageChangeInterrupted"),
    );
    expect(useSettingsStore.getState().projectLanguage).toBe("ja");
    expect(scheduleProjectMetadataWrite).not.toHaveBeenCalled();
  });

  it("B3e: 読込の間に保存できなくなったら、英語は適用しない", async () => {
    const finishLoad = controllableLoad();
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "en");
    });
    storeState.canSchedule = false;
    await act(async () => {
      finishLoad();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useSettingsStore.getState().projectLanguage).toBe("ja");
    expect(scheduleProjectMetadataWrite).not.toHaveBeenCalled();
  });

  it("B3f: 日本語への変更は、先読みを待たずに適用する", async () => {
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "ja");
    });
    expect(loadRegisteredEnglishPrompts).not.toHaveBeenCalled();
    expect(scheduleProjectMetadataWrite).toHaveBeenCalledWith(
      expect.objectContaining({ field: "language", value: "ja" }),
    );
  });
});
