import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import i18next from "@/lib/i18n";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
import { AiCategory } from "./AiCategory";

vi.mock("@/features/chat/useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));
vi.mock("@/features/prompt-library/PromptLibrarySection", () => ({
  PromptLibrarySection: () => null,
}));
vi.mock("../hooks/useProjectSettings", () => ({
  useProjectSettings: () => ({ project: null }),
}));

it("競合の読み直し後は案内のボタンか区画の先頭に焦点を戻し、区画外の焦点は保つ", async () => {
  const settings = { ...DEFAULT_AI_SETTINGS, provider: "ollama" as const };
  const loadSettings = vi
    .fn<() => Promise<void | "superseded">>()
    .mockResolvedValue(undefined);
  useAiSettingsStore.setState({
    settings,
    loadSettings,
    loadModels: vi.fn(),
    saveSettings: async () => false,
  });
  render(
    <RuntimeCapabilitiesProvider target="electron">
      <button type="button">外</button>
      <AiCategory />
    </RuntimeCapabilitiesProvider>,
  );
  const input = screen.getByDisplayValue(settings.ollamaEndpoint);
  fireEvent.change(input, { target: { value: "http://localhost:12435" } });
  await act(async () => fireEvent.blur(input));
  const outside = screen.getByText("外");
  const button = screen.getByRole("button", {
    name: i18next.t("settings.ai.saveConflict.action"),
  });

  async function startReload() {
    let finish!: (result?: "superseded" | Error) => void;
    loadSettings.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = (result) =>
          result instanceof Error ? reject(result) : resolve(result);
      }),
    );
    outside.focus();
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(button);
    await act(() => userEvent.keyboard("{Enter}"));
    expect(button).toBeDisabled();
    expect(button.closest("[inert]")).not.toBeNull();
    return finish;
  }

  const leave = await startReload();
  outside.focus();
  await act(async () => leave("superseded"));
  expect(document.activeElement).toBe(outside);

  const supersede = await startReload();
  await act(async () => supersede("superseded"));
  expect(document.activeElement).toBe(button);

  const fail = await startReload();
  await act(async () => fail(new Error()));
  expect(button).toBeEnabled();
  expect(document.activeElement).toBe(button);

  const succeed = await startReload();
  await act(async () => succeed());
  expect(button).not.toBeInTheDocument();
  expect(document.activeElement).not.toBe(document.body);
  expect(document.activeElement).toContainElement(
    screen.getByText(i18next.t("settings.scopeGlobal")),
  );
});
