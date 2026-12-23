// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import * as api from "@/features/chat/api";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { debugLog } from "@/lib/debugLog";
import i18next from "@/lib/i18n";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
import { AiProviderStep } from "./AiProviderStep";

beforeEach(() => {
  vi.spyOn(toast, "error").mockReturnValue(1);
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, provider: "openai" },
    hasApiKey: false,
    loadSettings: vi.fn(),
    loadModels: vi.fn(),
  });
  render(
    <RuntimeCapabilitiesProvider target="electron">
      <AiProviderStep onSetupLater={vi.fn()} />
    </RuntimeCapabilitiesProvider>,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  useAiSettingsStore.setState(useAiSettingsStore.getInitialState());
});

it("接続先の変更が失敗した時は選択を戻してキー欄を空にする", async () => {
  vi.spyOn(api, "saveAiSettings")
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce(null);
  const input = screen.getByPlaceholderText(
    i18next.t("preflight.keyPlaceholder"),
  );
  fireEvent.change(input, { target: { value: "draft" } });
  const provider = screen.getByRole("button", { name: "Ollama (local)" });
  await act(async () => fireEvent.click(provider));
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("common.saveFailed"),
  );
  expect(
    screen.getByPlaceholderText(i18next.t("preflight.keyPlaceholder")),
  ).toHaveValue("");
  expect(
    screen.getByRole("button", { name: i18next.t("preflight.saveKey") }),
  ).toBeDisabled();
  await act(async () => fireEvent.click(provider));
  expect(useAiSettingsStore.getState().settings?.provider).toBe("ollama");
  expect(toast.error).toHaveBeenCalledOnce();
});

it("モデルの選択が戻り、同じモデルを選び直せる", async () => {
  act(() => {
    useAiSettingsStore.setState({
      hasApiKey: true,
      settings: { ...DEFAULT_AI_SETTINGS, provider: "openai", model: "first" },
      models: ["first", "second"].map((id) => ({ id, name: id })),
    });
  });
  vi.spyOn(api, "saveAiSettings")
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce(null);
  const picker = screen.getByRole("combobox");
  const select = () =>
    fireEvent.change(picker, { target: { value: "second" } });
  await act(async () => select());
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("common.saveFailed"),
  );
  expect(picker).toHaveValue("first");
  await act(async () => select());
  expect(useAiSettingsStore.getState().settings?.model).toBe("second");
  expect(toast.error).toHaveBeenCalledOnce();
});

it("キーの保存を再試行でき、通知・表示・ログに入力値を出さない", async () => {
  const draft = "synthetic-input";
  const logs = [
    vi.spyOn(debugLog, "error"),
    vi.spyOn(debugLog, "warn"),
    vi.spyOn(console, "error"),
    vi.spyOn(console, "warn"),
    vi.spyOn(console, "log"),
  ];
  const save = vi
    .spyOn(api, "saveApiKey")
    .mockRejectedValueOnce(new Error(draft))
    .mockResolvedValueOnce(undefined);
  const input = screen.getByPlaceholderText(
    i18next.t("preflight.keyPlaceholder"),
  );
  const button = screen.getByRole("button", {
    name: i18next.t("preflight.saveKey"),
  });
  fireEvent.change(input, { target: { value: draft } });
  await act(async () => fireEvent.click(button));
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("common.saveFailed"),
  );
  expect(document.body.textContent?.includes(draft)).toBe(false);
  for (const log of logs) expect(log).not.toHaveBeenCalled();
  expect(input).toHaveValue(draft);
  await act(async () => fireEvent.click(button));
  expect(save).toHaveBeenCalledTimes(2);
  expect(useAiSettingsStore.getState().hasApiKey).toBe(true);
  expect(toast.error).toHaveBeenCalledOnce();
});
