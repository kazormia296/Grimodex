// @vitest-environment happy-dom
// 執筆言語を英語に変える時の先読み（B3・D4）。読込が済むまで言語を適用も保存もしない。
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/features/settings/settingsStore";
import i18next from "@/lib/i18n";
import { loadEnglishPrompts } from "@/prompts/index";
import { scheduleProjectMetadataWrite } from "./projectMetadataWriteQueue";
import { useProjectSettings } from "./useProjectSettings";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));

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
  useCurrentProjectId: () => "p1",
  useProjectStore: {
    getState: () => ({ projects: [] }),
    subscribe: () => () => {},
  },
}));
vi.mock("@/application/lifecycle/quiescenceLease", () => ({
  canScheduleQuiescenceMutation: () => true,
}));
vi.mock("./projectMetadataWriteQueue", () => ({
  scheduleAiPolicyChange: vi.fn(),
  scheduleProjectMetadataWrite: vi.fn(),
}));
vi.mock("@/prompts/index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/prompts/index")>()),
  loadEnglishPrompts: vi.fn(),
}));

describe("執筆言語を英語に変える時の先読み（B3・D4）", () => {
  beforeEach(() => {
    // 未消費の once の値を次の試験へ残さないため、既定値へ戻す（mockReset）。
    vi.mocked(loadEnglishPrompts).mockReset();
    vi.mocked(scheduleProjectMetadataWrite).mockReset();
    toastError.mockReset();
    useSettingsStore.setState({ projectLanguage: "ja" });
  });

  it("先読みが済むまで、新しい言語を適用も保存もしない", async () => {
    let finishLoad: () => void = () => {};
    vi.mocked(loadEnglishPrompts).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishLoad = resolve;
      }),
    );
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

  it("先読みが失敗したら言語は変えず、失敗を知らせる", async () => {
    vi.mocked(loadEnglishPrompts).mockRejectedValueOnce(new Error("chunk"));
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

  it("日本語への変更は、先読みを待たずに適用する", async () => {
    const { result } = renderHook(() => useProjectSettings());
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    act(() => {
      result.current.updateField("language", "ja");
    });
    expect(loadEnglishPrompts).not.toHaveBeenCalled();
    expect(scheduleProjectMetadataWrite).toHaveBeenCalledWith(
      expect.objectContaining({ field: "language", value: "ja" }),
    );
  });
});
