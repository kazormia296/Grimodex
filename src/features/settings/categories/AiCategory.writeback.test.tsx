// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  dispatchInvoke,
  type NapiBackendLike,
} from "@/../electron/shared/ipcContract";
import * as api from "@/features/chat/api";
import { detectCliBinary } from "@/features/chat/cliApi";
import { cliFailureCases } from "@/features/chat/cliFailure.testSupport";
import {
  archiveCodexSessionThread,
  testCodexAppServerConnection,
} from "@/features/chat/codexAppApi";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS, type AiSettings } from "@/features/chat/types";
import i18next, { ensureLocale } from "@/lib/i18n";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
import { useSettingsStore } from "../settingsStore";
import { AiCategory } from "./AiCategory";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, options?: { error?: string }) => options?.error ?? key,
  }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/features/chat/api", () => ({
  getAiSettings: vi.fn(),
  hasApiKey: vi.fn(),
  saveApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  saveAiSettings: vi.fn(),
  setModelInfoAutoUpdate: vi.fn(),
}));
vi.mock("@/features/chat/cliApi", () => ({
  detectCliBinary: vi.fn(),
  testCliConnection: vi.fn(),
}));
vi.mock("@/features/chat/codexAppApi", () => ({
  archiveCodexSessionThread: vi.fn(),
  testCodexAppServerConnection: vi.fn(),
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: {
    getState: () => ({ sessions: [{ projectId: "project", id: "session" }] }),
  },
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project",
}));
vi.mock("@/features/ime/workspaceScope", () => ({
  getCurrentImeWorkspaceIdentity: () => ({ path: "/workspace" }),
}));
vi.mock("@/features/chat/useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));
// 設定の保存の試験なので、同じ画面のプロンプトライブラリは読まない。
vi.mock("@/features/prompt-library/PromptLibrarySection", () => ({
  PromptLibrarySection: () => null,
}));
vi.mock("../hooks/useProjectSettings", () => ({
  useProjectSettings: () => ({ project: null }),
}));

const initial: AiSettings = {
  ...DEFAULT_AI_SETTINGS,
  provider: "cli",
  cli: {
    kind: "codex",
    codexTransport: "app-server",
    binaryPath: "/old/codex",
  },
};
const foreign = { ...initial, ollamaEndpoint: "http://localhost:12435" };
const loadModels = vi.fn();
let persisted: AiSettings;
const backend = {
  getAiSettings: async () => JSON.stringify(persisted),
  saveAiSettings: async (next: AiSettings) => {
    persisted = next;
  },
} as unknown as NapiBackendLike;
const saveInMain = (settings: AiSettings, before?: AiSettings) =>
  dispatchInvoke(
    "save_ai_settings",
    { settings, before },
    { backend, shell: {} },
  );

beforeEach(() => {
  vi.resetAllMocks();
  persisted = initial;
  useAiSettingsStore.setState({ settings: null, hasApiKey: false, loadModels });
  vi.mocked(api.getAiSettings).mockImplementation(async () => persisted);
  vi.mocked(api.hasApiKey).mockResolvedValue(false);
  vi.mocked(api.saveAiSettings).mockImplementation(async (settings, before) => {
    const result = await saveInMain(settings, before);
    if (!result.ok)
      throw Object.assign(new Error(result.error), result.errorInfo);
    return result.value as AiSettings;
  });
});

async function renderCategory() {
  // 読み込み後の effect まで act の中で済ませる。findByText で待つだけだと、描画は
  // 見えても接続先欄のマウント時の effect（キー入力を空にする）が残ったまま戻る
  // ことがあり、直後の入力が次の描画で消える。
  await act(async () => {
    render(
      <RuntimeCapabilitiesProvider target="electron">
        <AiCategory />
      </RuntimeCapabilitiesProvider>,
    );
  });
  await screen.findByText("settings.ai.provider");
  loadModels.mockClear();
}

it("App Server の接続確認で理由に対応する文を表示する", async () => {
  const [, code, text] = cliFailureCases[2];
  vi.mocked(testCodexAppServerConnection).mockRejectedValueOnce(
    new Error(code),
  );
  await renderCategory();
  fireEvent.click(
    screen.getByRole("button", { name: "settings.ai.codexAppServerTest" }),
  );
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(text),
  );
});

function detectLater() {
  let finish!: (path: string) => void;
  vi.mocked(detectCliBinary).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "settings.ai.autoDetect" }),
  );
  expect(detectCliBinary).toHaveBeenCalledWith("codex");
  return () => finish("/detected/codex");
}

it.each(["provider archive", "CLI archive", "detection"])(
  "does not send settings after %s if this window saved during the wait",
  async (operation) => {
    await renderCategory();
    let finish: () => void;
    if (operation === "detection") {
      finish = detectLater();
    } else {
      vi.mocked(archiveCodexSessionThread).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      if (operation === "provider archive") {
        fireEvent.click(screen.getByRole("button", { name: "OpenAI" }));
      } else {
        fireEvent.change(screen.getByDisplayValue("Codex CLI (codex)"), {
          target: { value: "claude" },
        });
      }
      expect(archiveCodexSessionThread).toHaveBeenCalledOnce();
    }
    await act(async () => {
      await useAiSettingsStore
        .getState()
        .saveSettings({ ...initial, thinkingEnabled: false });
    });
    await act(async () => finish());
    expect(api.saveAiSettings).toHaveBeenCalledOnce();
    expect(persisted).toEqual({ ...initial, thinkingEnabled: false });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "keeps a foreign connection change while detection waits (already reloaded: %s)",
  async (reloaded) => {
    await renderCategory();
    const finish = detectLater();
    expect((await saveInMain(foreign, initial)).ok).toBe(true);
    if (reloaded) {
      await act(async () => {
        await expect(
          useAiSettingsStore
            .getState()
            .saveSettings({ ...initial, model: "local" }),
        ).resolves.toBe(false);
      });
    }
    vi.mocked(toast.error).mockClear();
    loadModels.mockClear();
    const callsBeforeDetection = vi.mocked(api.saveAiSettings).mock.calls
      .length;
    await act(async () => finish());
    expect(api.saveAiSettings).toHaveBeenCalledTimes(
      callsBeforeDetection + (reloaded ? 0 : 1),
    );
    expect(persisted).toEqual(foreign);
    expect(useAiSettingsStore.getState().settings).toEqual(foreign);
    expect(toast.error).toHaveBeenCalledTimes(reloaded ? 0 : 1);
    expect(toast.success).not.toHaveBeenCalled();
    // Conflict recovery can reload the catalog via the settings effect.
    expect(loadModels.mock.calls.length).toBeLessThanOrEqual(reloaded ? 0 : 1);
  },
);

it("stops detection when a newer submission is still waiting for main", async () => {
  await renderCategory();
  const finish = detectLater();
  const save = vi.mocked(api.saveAiSettings);
  const submit = save.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  save.mockImplementationOnce(async (...args) => {
    await pending;
    return submit(...args);
  });
  const writing = useAiSettingsStore.getState().saveSettings({
    ...initial,
    thinkingEnabled: false,
  });

  try {
    await act(async () => finish());
    expect(useAiSettingsStore.getState().settings).toEqual(initial);
  } finally {
    await act(async () => {
      release();
      await writing;
    });
  }
  expect(save).toHaveBeenCalledOnce();
  expect(persisted).toEqual({ ...initial, thinkingEnabled: false });
});

it("does not write back from a screen reopened while a save is still waiting", async () => {
  await renderCategory();
  const save = vi.mocked(api.saveAiSettings);
  const submit = save.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  save.mockImplementationOnce(async (...args) => {
    await pending;
    return submit(...args);
  });
  const edited = {
    ...initial,
    cli: { ...initial.cli!, binaryPath: "/new/codex" },
  };
  const writing = useAiSettingsStore.getState().saveSettings(edited);

  // 開き直した画面は、保存が終わるまで前の値を表示する。
  cleanup();
  await renderCategory();
  const finish = detectLater();
  try {
    await act(async () => finish());
  } finally {
    await act(async () => {
      release();
      await writing;
    });
  }
  expect(save).toHaveBeenCalledOnce();
  expect(persisted).toEqual(edited);
  expect(toast.success).not.toHaveBeenCalled();
});

it("still saves the detected path after an auto-update toggle during the wait", async () => {
  await renderCategory();
  const finish = detectLater();
  act(() => {
    useAiSettingsStore.setState({
      settings: { ...initial, modelInfoAutoUpdate: false },
    });
  });
  await act(async () => finish());
  expect(persisted.cli?.binaryPath).toBe("/detected/codex");
});

it("競合後の再読込が終わらない時も通知は一度で元の選択に戻る", async () => {
  await renderCategory();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(
    Object.assign(new Error(), { code: "AI_SETTINGS_CONFLICT" }),
  );
  vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "OpenAI" })),
  );
  expect(toast.error).toHaveBeenCalledOnce();
  expect(screen.getByDisplayValue("/old/codex")).toBeVisible();
});

it("プロバイダの保存をやり直すまでは元の選択を表示する", async () => {
  await renderCategory();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  const button = screen.getByRole("button", { name: "OpenAI" });
  await act(async () => fireEvent.click(button));
  expect(toast.error).toHaveBeenCalledOnce();
  expect(screen.getByDisplayValue("/old/codex")).toBeVisible();
  expect(persisted.provider).toBe("cli");
  await act(async () => fireEvent.click(button));
  useSettingsStore.getState().discardPending();
  expect(persisted.provider).toBe("openai");
  expect(toast.error).toHaveBeenCalledOnce();
});

it("画面の提供元と保存済みの提供元が違う間は、キーを保存・削除しない", async () => {
  persisted = {
    ...initial,
    provider: "openai",
    aiNovelist: { sampling: { badwords: "first" } },
  };
  await renderCategory();
  let fail!: () => void;
  vi.mocked(api.saveAiSettings)
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error());
        }),
    )
    .mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "AI のべりすと" })),
  );
  // 切替の保存中に編集を続け、切替先の画面を未保存のまま残す。
  fireEvent.change(screen.getByDisplayValue("first"), {
    target: { value: "second" },
  });
  await act(async () => fail());
  expect(screen.getByText("editor.status.unsaved")).toBeVisible();
  expect(screen.getByDisplayValue("second")).toBeVisible();
  expect(useAiSettingsStore.getState().settings?.provider).toBe("openai");
  const input = screen.getByPlaceholderText("sk-...");
  fireEvent.change(input, { target: { value: "synthetic-input" } });
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.saveKey")),
  );
  expect(api.saveApiKey).not.toHaveBeenCalled();
  expect.soft(input).toHaveValue("");
  act(() => useAiSettingsStore.setState({ hasApiKey: true }));
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.deleteKey")),
  );
  expect(api.deleteApiKey).not.toHaveBeenCalled();
});

it("提供元の切替に成功しても前のキー入力を引き継がない", async () => {
  persisted = { ...initial, provider: "openai" };
  await renderCategory();
  fireEvent.change(screen.getByPlaceholderText("sk-..."), {
    target: { value: "synthetic-input" },
  });
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "OpenRouter" })),
  );
  useSettingsStore.getState().discardPending();
  expect(persisted.provider).toBe("openrouter");
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.saveKey")),
  );
  expect(api.saveApiKey).not.toHaveBeenCalled();
  expect(screen.getByPlaceholderText("sk-...")).toHaveValue("");
});

it("接続先の変更が競合したら読み直した接続先にはキーを引き継がない", async () => {
  persisted = { ...initial, provider: "openai" };
  await renderCategory();
  fireEvent.change(screen.getByPlaceholderText("sk-..."), {
    target: { value: "synthetic-input" },
  });
  const other = { ...persisted, provider: "anthropic" as const };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "OpenRouter" })),
  );
  expect(useAiSettingsStore.getState().settings).toEqual(other);
  expect(screen.getByPlaceholderText("sk-...")).toHaveValue("");
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.saveKey")),
  );
  expect(api.saveApiKey).not.toHaveBeenCalled();
});

async function failConsecutiveEdits(input: HTMLElement, values: string[]) {
  vi.mocked(api.saveAiSettings).mockRejectedValue(new Error());
  for (const value of values) {
    await act(async () => fireEvent.change(input, { target: { value } }));
  }
  expect(api.saveAiSettings).toHaveBeenCalledTimes(values.length);
  expect(toast.error).toHaveBeenCalledTimes(values.length);
  const id = vi.mocked(toast.error).mock.calls[0][1]?.id;
  expect(id).toBeTruthy();
  for (const [message, options] of vi.mocked(toast.error).mock.calls) {
    expect(message).toBe(i18next.t("common.saveFailed"));
    expect(options?.id).toBe(id);
  }
}

it("接続先の連続入力では保存失敗の通知を一つにまとめる", async () => {
  persisted = {
    ...initial,
    provider: "openai-compatible",
    openaiCompatible: { baseUrl: "http://localhost:1234/v1" },
  };
  await renderCategory();
  const input = screen.getByDisplayValue(persisted.openaiCompatible.baseUrl);
  await failConsecutiveEdits(input, [
    "http://localhost:1",
    "http://localhost:12",
  ]);
  expect(input).toHaveValue("http://localhost:12");
});

it("sampling の連続入力では保存失敗の通知を一つにまとめる", async () => {
  persisted = {
    ...initial,
    provider: "ai-novelist",
    aiNovelist: { sampling: { badwords: "first" } },
  };
  await renderCategory();
  const input = screen.getByDisplayValue("first");
  await failConsecutiveEdits(input, ["second", "third"]);
  expect(input).toHaveValue("third");
});

const conflictAction = "settings.ai.saveConflict.action";

function expectConflictNotice() {
  expect(screen.getByText("settings.ai.saveConflict.title")).toBeVisible();
  expect(screen.getByText("settings.ai.saveConflict.body")).toBeVisible();
  expect(screen.getByRole("button", { name: conflictAction })).toBeEnabled();
  expect(screen.getByText("settings.ai.saveConflict.hint")).toBeVisible();
  expect(screen.queryByText("editor.status.unsaved")).toBeNull();
  expect(screen.queryByText("common.reset")).toBeNull();
  expect(screen.queryByText("common.retry")).toBeNull();
}

async function discardDraft() {
  await act(async () => fireEvent.click(screen.getByText(conflictAction)));
}

it("競合の案内は日本語と英語で表示できる", async () => {
  await ensureLocale("en");
  const notice = (lng: string) =>
    i18next.t("settings.ai.saveConflict", { lng, returnObjects: true });
  expect(notice("ja")).toEqual({
    title: "この変更はまだ保存されていません",
    body: "ほかの画面で接続設定が変わりました。今の設定を表示してから、入力し直してください。",
    action: "入力を取り消して今の設定を表示",
    hint: "このボタンは、保存済みの API キーや接続先を消しません。",
  });
  expect(notice("en")).toEqual({
    title: "This change has not been saved",
    body: "Connection settings were changed in another window. Show the current settings, then enter your change again.",
    action: "Discard input and show current settings",
    hint: "This button does not delete saved API keys or endpoints.",
  });
});

it.each([false, true])(
  "競合後に読み直せた時だけ入力を確定値に戻す（読込失敗: %s）",
  async (reloadFails) => {
    await renderCategory();
    expect((await saveInMain(foreign, initial)).ok).toBe(true);
    if (reloadFails)
      vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
    const input = screen.getByDisplayValue("/old/codex");
    fireEvent.change(input, { target: { value: "/typed/codex" } });
    await act(async () => fireEvent.blur(input));
    expect(toast.error).toHaveBeenCalledOnce();
    expect(input).toHaveValue(reloadFails ? "/typed/codex" : "/old/codex");
    if (reloadFails) {
      expectConflictNotice();
      await discardDraft();
      expect(input).toHaveValue("/old/codex");
    }
    expect(screen.queryByText(conflictAction)).toBeNull();
    expect(screen.queryByText("editor.status.unsaved")).toBeNull();
    expect(persisted).toEqual(foreign);
  },
);

it("入力中に設定を読み直しても打ち始めた時の接続と照合する", async () => {
  await renderCategory();
  const input = screen.getByDisplayValue("/old/codex");
  fireEvent.change(input, { target: { value: "/typed/codex" } });
  expect((await saveInMain(foreign, initial)).ok).toBe(true);
  await act(() => useAiSettingsStore.getState().loadSettings());
  await act(async () => fireEvent.blur(input));
  expect(api.saveAiSettings).not.toHaveBeenCalled();
  expect(input).toHaveValue("/typed/codex");
  expectConflictNotice();
});

async function failPathSave() {
  await renderCategory();
  const input = screen.getByDisplayValue("/old/codex");
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  fireEvent.change(input, { target: { value: "/typed/codex" } });
  await act(async () => fireEvent.blur(input));
  vi.mocked(api.saveAiSettings).mockClear();
  vi.mocked(toast.error).mockClear();
  return input;
}

async function retryDraft() {
  await act(async () => fireEvent.click(screen.getByText("common.retry")));
}

it.each([false, true])(
  "接続設定が変わったら再試行を断り入力を残す（再読込済み: %s）",
  async (reloaded) => {
    const input = await failPathSave();
    expect((await saveInMain(foreign, initial)).ok).toBe(true);
    if (reloaded) await act(() => useAiSettingsStore.getState().loadSettings());
    await retryDraft();
    expect(api.saveAiSettings).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("settings.ai.connectionSettingsConflict"),
      expect.objectContaining({ id: "ai-connection-settings-conflict" }),
    );
    expect(input).toHaveValue("/typed/codex");
    expectConflictNotice();
    expect(persisted).toEqual(foreign);
  },
);

async function conflictAfterPathEdit() {
  const input = await failPathSave();
  expect(screen.getByText("editor.status.unsaved")).toBeVisible();
  expect(screen.getByText("common.retry")).toBeVisible();
  expect(screen.queryByText(conflictAction)).toBeNull();
  expect((await saveInMain(foreign, initial)).ok).toBe(true);
  await retryDraft();
  vi.mocked(toast.error).mockClear();
  return input;
}

it("競合の読み直しに失敗しても入力を残し、もう一度押すと最新の設定を編集できる", async () => {
  const input = await conflictAfterPathEdit();
  const current = {
    ...foreign,
    cli: { ...foreign.cli!, binaryPath: "/current/codex" },
  };
  expect((await saveInMain(current, foreign)).ok).toBe(true);
  vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
  await discardDraft();
  expect(input).toHaveValue("/typed/codex");
  expectConflictNotice();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("common.saveFailed"),
    { id: "ai-settings-save-failed" },
  );
  await discardDraft();
  expect(input).toHaveValue("/current/codex");
  expect(screen.queryByText(conflictAction)).toBeNull();
  expect(api.saveAiSettings).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "/new/codex" } });
  await act(async () => fireEvent.blur(input));
  expect(persisted).toEqual({
    ...current,
    cli: { ...current.cli, binaryPath: "/new/codex" },
  });
});

function deferSettingsRead(snapshot: AiSettings) {
  let finish!: () => void;
  vi.mocked(api.getAiSettings).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve(snapshot);
    }),
  );
  return finish;
}

it("競合の読み直しボタンを続けて押しても一度だけ読み直す", async () => {
  await conflictAfterPathEdit();
  vi.mocked(api.getAiSettings).mockClear();
  const finish = deferSettingsRead(foreign);
  const button = screen.getByRole("button", { name: conflictAction });
  await discardDraft();
  await discardDraft();
  expect(api.getAiSettings).toHaveBeenCalledOnce();
  expect(button).toBeDisabled();
  await act(async () => finish());
  expect(screen.queryByText(conflictAction)).toBeNull();
});

it.each([false, true])(
  "競合の読み直しが別の読み込みに追い越されたら入力と案内を残す（後続の失敗: %s）",
  async (fails) => {
    const input = await conflictAfterPathEdit();
    const finish = deferSettingsRead(foreign);
    await discardDraft();
    expect(input.closest("[inert]")).not.toBeNull();
    await act(async () => {
      if (fails)
        vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
      const later = useAiSettingsStore.getState().loadSettings();
      if (fails) await expect(later).rejects.toThrow();
      else await later;
      finish();
    });
    expect(input).toHaveValue("/typed/codex");
    expect(input.closest("[inert]")).toBeNull();
    expectConflictNotice();
  },
);

it.each([false, true])(
  "競合の読み直し中の次の入力を消さない（保存を開始: %s）",
  async (save) => {
    const input = await conflictAfterPathEdit();
    const finish = deferSettingsRead(foreign);
    await discardDraft();
    fireEvent.change(input, { target: { value: "/next/codex" } });
    if (save) {
      vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
      await act(async () => fireEvent.blur(input));
    }
    await act(async () => finish());
    expect(input).toHaveValue("/next/codex");
    if (save) expect(screen.getByText("common.retry")).toBeVisible();
  },
);

it("競合の読み直し中に同じ画面で別の保存が始まったら入力を取り消さない", async () => {
  const input = await conflictAfterPathEdit();
  const finish = deferSettingsRead(foreign);
  await discardDraft();
  await act(async () => {
    await useAiSettingsStore.getState().saveSettings({
      ...foreign,
      thinkingEnabled: false,
    });
    finish();
  });
  expect(input).toHaveValue("/typed/codex");
  expectConflictNotice();
});

async function conflictAfterSamplingEdit(switchProvider = true) {
  persisted = {
    ...initial,
    provider: "ai-novelist",
    aiNovelist: { sampling: { badwords: "first" } },
  };
  await renderCategory();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue("first"), {
      target: { value: "second" },
    }),
  );
  const other = switchProvider
    ? { ...persisted, provider: "openai" as const }
    : { ...persisted, ollamaEndpoint: foreign.ollamaEndpoint };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await retryDraft();
  expect(useAiSettingsStore.getState().settings).toEqual(other);
  expect(screen.getByDisplayValue("second")).toBeVisible();
  vi.mocked(toast.error).mockClear();
}

it("同じ提供元でも競合の読み直しに成功した時だけキー入力を取り消す", async () => {
  await conflictAfterSamplingEdit(false);
  const input = screen.getByPlaceholderText("sk-...");
  fireEvent.change(input, { target: { value: "synthetic-input" } });
  vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
  await discardDraft();
  expect(input).toHaveValue("synthetic-input");
  expect(input.closest("[inert]")).toBeNull();
  expectConflictNotice();
  const finish = deferSettingsRead(persisted);
  await discardDraft();
  expect(input.closest("[inert]")).not.toBeNull();
  await act(async () => finish());
  expect(screen.getByPlaceholderText("sk-...")).toHaveValue("");
  expect(input.closest("[inert]")).toBeNull();
  expect(api.deleteApiKey).not.toHaveBeenCalled();
});

it("提供元が競合中のキー保存は入力を消して知らせる", async () => {
  await conflictAfterSamplingEdit();
  const input = screen.getByPlaceholderText("sk-...");
  fireEvent.change(input, { target: { value: "synthetic-input" } });
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.saveKey")),
  );
  expect(api.saveApiKey).not.toHaveBeenCalled();
  expect(input).toHaveValue("");
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("settings.ai.connectionSettingsConflict"),
    expect.objectContaining({ id: "ai-connection-settings-conflict" }),
  );
});

it("提供元が競合中のキー削除は断って知らせる", async () => {
  vi.mocked(api.hasApiKey).mockResolvedValue(true);
  await conflictAfterSamplingEdit();
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.deleteKey")),
  );
  expect(api.deleteApiKey).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    i18next.t("settings.ai.connectionSettingsConflict"),
    expect.objectContaining({ id: "ai-connection-settings-conflict" }),
  );
});

it("Ollama のコンテキスト長の打ち直しは同じモデルに限る", async () => {
  persisted = { ...initial, provider: "ollama", model: "first" };
  await renderCategory();
  const input = screen.getByLabelText("settings.ai.ollamaEffectiveContext");
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  fireEvent.change(input, { target: { value: "4096" } });
  await act(async () => fireEvent.blur(input));
  const other = { ...persisted, model: "second" };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await retryDraft();
  expectConflictNotice();
  fireEvent.change(input, { target: { value: "8192" } });
  await act(async () => fireEvent.blur(input));
  expect(api.saveAiSettings).toHaveBeenCalledOnce();
  expect(persisted).toEqual(other);
  expect(input).toHaveValue(4096);
});

it("再試行の読込中に始まった保存も確定してから接続を比べる", async () => {
  const input = await failPathSave();
  const finishRead = deferSettingsRead(initial);
  await retryDraft();
  const save = vi.mocked(api.saveAiSettings);
  const submit = save.getMockImplementation()!;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  save.mockImplementationOnce(async (...args) => {
    await pending;
    return submit(...args);
  });
  const writing = useAiSettingsStore.getState().saveSettings(foreign);
  await act(async () => finishRead());
  await act(async () => {
    release();
    await writing;
  });
  expect(save).toHaveBeenCalledOnce();
  expect(persisted).toEqual(foreign);
  expect(input).toHaveValue("/typed/codex");
  expectConflictNotice();
});

it("競合後にパスを打ち直すと直近の設定を基準に保存する", async () => {
  const input = await failPathSave();
  expect((await saveInMain(foreign, initial)).ok).toBe(true);
  await act(() => useAiSettingsStore.getState().loadSettings());
  await retryDraft();
  fireEvent.change(input, { target: { value: "/reviewed/codex" } });
  await act(async () => fireEvent.blur(input));
  expect(persisted).toEqual({
    ...foreign,
    cli: { ...foreign.cli, binaryPath: "/reviewed/codex" },
  });
  expect(screen.queryByText("editor.status.unsaved")).toBeNull();
});

it("提供元が変わったら未保存の入力をリセットして今の設定を編集できる", async () => {
  const input = await failPathSave();
  const other = { ...initial, provider: "ollama" as const };
  expect((await saveInMain(other, initial)).ok).toBe(true);
  await retryDraft();
  expect(input).toHaveValue("/typed/codex");
  await discardDraft();
  const endpoint = screen.getByDisplayValue(other.ollamaEndpoint);
  fireEvent.change(endpoint, { target: { value: foreign.ollamaEndpoint } });
  await act(async () => fireEvent.blur(endpoint));
  expect(persisted).toEqual({
    ...other,
    ollamaEndpoint: foreign.ollamaEndpoint,
  });
});

async function renderEndpoints() {
  const first = { id: "a", label: "A", baseUrl: "http://localhost:1234/v1" };
  const second = { id: "b", label: "B", baseUrl: "http://localhost:2345/v1" };
  persisted = {
    ...initial,
    provider: "openai-compatible",
    openaiCompatible: { baseUrl: first.baseUrl },
    openaiCompatibleEndpoints: [first, second],
    activeOpenaiCompatibleEndpointId: first.id,
  };
  await renderCategory();
  return { first, second };
}

async function changeSecondUrl() {
  const [first, second] = persisted.openaiCompatibleEndpoints!;
  const other = {
    ...persisted,
    openaiCompatibleEndpoints: [
      first,
      { ...second, baseUrl: "http://localhost:3456/v1" },
    ],
  };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
}

function typeEndpointKeys() {
  for (const input of screen.getAllByPlaceholderText("sk-...")) {
    fireEvent.change(input, { target: { value: "synthetic-input" } });
  }
}

it.each(["保存失敗", "別の窓の接続先を再読込"])(
  "接続先以外の設定では一致するキー入力を残す（%s）",
  async (result) => {
    await renderEndpoints();
    typeEndpointKeys();
    if (result === "保存失敗")
      vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
    else await changeSecondUrl();
    await act(async () =>
      fireEvent.change(
        screen.getByDisplayValue("settings.ai.toolProtocolAuto"),
        { target: { value: "native" } },
      ),
    );
    if (result === "保存失敗") expect(toast.error).toHaveBeenCalledOnce();
    else
      expect(
        screen.getByDisplayValue("http://localhost:3456/v1"),
      ).toBeVisible();
    const [first, second] = screen.getAllByPlaceholderText("sk-...");
    expect(first).toHaveValue("synthetic-input");
    expect(second).toHaveValue(result === "保存失敗" ? "synthetic-input" : "");
  },
);

it("競合中にほかの窓で消えた接続先を読み直しても保存済みのキーを削除しない", async () => {
  vi.mocked(api.hasApiKey).mockResolvedValue(true);
  const { first, second } = await renderEndpoints();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue(second.label), {
      target: { value: "edited" },
    }),
  );
  await changeSecondUrl();
  await retryDraft();
  expect(screen.getByDisplayValue("edited")).toBeVisible();
  const current = { ...persisted, openaiCompatibleEndpoints: [first] };
  expect((await saveInMain(current, persisted)).ok).toBe(true);
  await discardDraft();
  expect(screen.queryByDisplayValue("edited")).toBeNull();
  expect(screen.queryByDisplayValue(second.label)).toBeNull();
  expect(screen.getByDisplayValue(first.label)).toBeVisible();
  expect(api.deleteApiKey).not.toHaveBeenCalled();
  expect(api.saveAiSettings).toHaveBeenCalledOnce();
});

it("競合の読み直しに成功した時だけ URL と全接続先のキー入力を取り消す", async () => {
  const { first } = await renderEndpoints();
  const draftUrl = `${first.baseUrl}/draft`;
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue(first.baseUrl), {
      target: { value: draftUrl },
    }),
  );
  const other = { ...persisted, ollamaEndpoint: foreign.ollamaEndpoint };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await retryDraft();
  typeEndpointKeys();
  vi.mocked(api.getAiSettings).mockRejectedValueOnce(new Error());
  await discardDraft();
  expectConflictNotice();
  expect(screen.getByDisplayValue(draftUrl)).toBeVisible();
  expect(screen.getAllByDisplayValue("synthetic-input")).toHaveLength(2);
  const fields = [
    screen.getByDisplayValue(draftUrl),
    ...screen.getAllByPlaceholderText("sk-..."),
    screen.getByRole("button", { name: "OpenAI" }),
  ];
  const finish = deferSettingsRead(other);
  await discardDraft();
  for (const field of fields) expect(field.closest("[inert]")).not.toBeNull();
  await act(async () => finish());
  for (const field of fields) expect(field.closest("[inert]")).toBeNull();
  expect(screen.getByDisplayValue(first.baseUrl)).toBeVisible();
  expect(screen.queryByDisplayValue(draftUrl)).toBeNull();
  const inputs = screen.getAllByPlaceholderText("sk-...");
  expect(inputs).toHaveLength(2);
  for (const input of inputs) expect(input).toHaveValue("");
  expect(api.deleteApiKey).not.toHaveBeenCalled();
  expect(api.saveApiKey).not.toHaveBeenCalled();
});

it("接続先の再試行では一致するキー入力を残し、取り消しでは全欄を空にする", async () => {
  const { first } = await renderEndpoints();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue(first.label), {
      target: { value: "edited" },
    }),
  );
  await changeSecondUrl();
  for (const action of ["common.retry", conflictAction]) {
    typeEndpointKeys();
    await act(async () => fireEvent.click(screen.getByText(action)));
    expect(screen.getAllByPlaceholderText("sk-...")).toHaveLength(2);
    const [a, b] = screen.getAllByPlaceholderText("sk-...");
    expect
      .soft(a, action)
      .toHaveValue(action === "common.retry" ? "synthetic-input" : "");
    expect.soft(b, action).toHaveValue("");
  }
  expect(screen.getByDisplayValue("http://localhost:3456/v1")).toBeVisible();
});

it("保存に失敗した URL 用のキーを次に保存した URL に渡さない", async () => {
  const baseUrl = "http://localhost:1234/v1";
  persisted = {
    ...initial,
    provider: "openai-compatible",
    openaiCompatible: { baseUrl },
  };
  vi.mocked(api.hasApiKey).mockImplementation(
    async () => persisted.openaiCompatible.baseUrl === baseUrl,
  );
  await renderCategory();
  await screen.findByText("settings.ai.keySet");
  const url = screen.getByDisplayValue(baseUrl);
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(url, { target: { value: "http://localhost:4321/v1" } }),
  );
  expect(screen.getByText("common.retry")).toBeVisible();
  typeEndpointKeys();
  const next = "http://localhost:4321/v2";
  await act(async () => fireEvent.change(url, { target: { value: next } }));
  expect(persisted.openaiCompatible.baseUrl).toBe(next);
  await act(async () =>
    fireEvent.click(screen.getByText("settings.ai.saveKey")),
  );
  expect(api.saveApiKey).not.toHaveBeenCalled();
  expect(screen.getByPlaceholderText("sk-...")).toHaveValue("");
});

it("モデル情報の自動更新の保存失敗では未確定の URL 用のキーだけ消す", async () => {
  vi.stubGlobal("grimodex", { shell: "electron" });
  try {
    const { first } = await renderEndpoints();
    vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
    await act(async () =>
      fireEvent.change(screen.getByDisplayValue(first.baseUrl), {
        target: { value: "http://localhost:4321/v1" },
      }),
    );
    typeEndpointKeys();
    vi.mocked(api.setModelInfoAutoUpdate).mockRejectedValueOnce(new Error());
    await act(async () =>
      fireEvent.click(
        screen.getByRole("switch", {
          name: "settings.ai.modelInfoAutoUpdate",
        }),
      ),
    );
    expect(api.setModelInfoAutoUpdate).toHaveBeenCalledOnce();
    const [a, b] = screen.getAllByPlaceholderText("sk-...");
    expect(a).toHaveValue("");
    expect(b).toHaveValue("synthetic-input");
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(["http://localhost:1234/v1/", "http://LOCALHOST:1234/v1"])(
  "同じ origin の URL に直してもキー入力と設定済み表示を保つ（%s）",
  async (baseUrl) => {
    const { first } = await renderEndpoints();
    const url = screen.getByDisplayValue(first.baseUrl);
    const [input] = screen.getAllByPlaceholderText("sk-...");
    fireEvent.change(input, { target: { value: "synthetic-input" } });
    await act(async () =>
      fireEvent.change(url, { target: { value: baseUrl } }),
    );
    expect(input).toHaveValue("synthetic-input");
    await act(async () =>
      fireEvent.click(screen.getAllByText("settings.ai.saveKey")[0]),
    );
    expect(api.saveApiKey).toHaveBeenCalledExactlyOnceWith(
      "openai-compatible",
      "synthetic-input",
      first.id,
      first.baseUrl,
    );
    expect(screen.getByText("settings.ai.keySet")).toBeVisible();
    await act(async () =>
      fireEvent.change(url, { target: { value: first.baseUrl } }),
    );
    expect(screen.getByText("settings.ai.keySet")).toBeVisible();
  },
);

it.each([
  ["http://localhost:4321/v1/extra", true],
  ["http://localhost:4322/v1", false],
] as const)(
  "再試行後の照会中に URL が変わっても同じ origin の結果だけ表示する（%s）",
  async (value, sameOrigin) => {
    const { first } = await renderEndpoints();
    const url = screen.getByDisplayValue(first.baseUrl);
    const next = "http://localhost:4321/v1";
    vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
    await act(async () => fireEvent.change(url, { target: { value: next } }));
    let finish!: () => void;
    vi.mocked(api.hasApiKey).mockImplementation(async () => {
      if (persisted.openaiCompatible.baseUrl !== next) return false;
      return new Promise<boolean>((resolve) => {
        finish = () => resolve(true);
      });
    });
    await retryDraft();
    expect(persisted.openaiCompatible.baseUrl).toBe(next);
    await act(async () => fireEvent.change(url, { target: { value } }));
    await act(async () => finish());
    if (sameOrigin)
      expect(screen.getByText("settings.ai.keySet")).toBeVisible();
    else expect(screen.queryByText("settings.ai.keySet")).toBeNull();
  },
);

it("URL の再試行成功後に保存先のキー有無を照会する", async () => {
  const baseUrl = "http://localhost:1234/v1";
  const nextUrl = "http://localhost:4321/v1";
  persisted = {
    ...initial,
    provider: "openai-compatible",
    openaiCompatible: { baseUrl },
  };
  const checked: string[] = [];
  vi.mocked(api.hasApiKey).mockImplementation(async () => {
    checked.push(persisted.openaiCompatible.baseUrl);
    return persisted.openaiCompatible.baseUrl === baseUrl;
  });
  await renderCategory();
  await screen.findByText("settings.ai.keySet");
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue(baseUrl), {
      target: { value: nextUrl },
    }),
  );
  await retryDraft();
  expect(persisted.openaiCompatible.baseUrl).toBe(nextUrl);
  expect(checked.at(-1)).toBe(nextUrl);
  expect(screen.getByPlaceholderText("sk-...")).toBeVisible();
  expect(screen.queryByText("settings.ai.keySet")).toBeNull();
});

it("URL を打ち直した時は現在の接続先一覧と既定の選択を使う", async () => {
  const { first, second } = await renderEndpoints();
  const input = screen.getByDisplayValue(first.baseUrl);
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(input, { target: { value: "http://localhost:1" } }),
  );
  const other = {
    ...persisted,
    openaiCompatible: { baseUrl: second.baseUrl },
    openaiCompatibleEndpoints: [second, first],
    activeOpenaiCompatibleEndpointId: second.id,
  };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await act(() => useAiSettingsStore.getState().loadSettings());
  await retryDraft();
  expect(input).toHaveValue("http://localhost:1");
  const baseUrl = "http://localhost:1567/v1";
  await act(async () =>
    fireEvent.change(input, { target: { value: baseUrl } }),
  );
  expect(persisted).toEqual({
    ...other,
    openaiCompatibleEndpoints: [second, { ...first, baseUrl }],
  });
});

it("sampling の再試行では入力した欄だけを最新の設定に反映する", async () => {
  persisted = {
    ...initial,
    provider: "ai-novelist",
    aiNovelist: { sampling: { badwords: "first", top_a: 0.2 } },
  };
  await renderCategory();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error());
  await act(async () =>
    fireEvent.change(screen.getByDisplayValue("first"), {
      target: { value: "second" },
    }),
  );
  const other = {
    ...persisted,
    thinkingEnabled: false,
    aiNovelist: {
      multilingualMode: true,
      sampling: { badwords: "first", top_a: 0.4 },
    },
  };
  expect((await saveInMain(other, persisted)).ok).toBe(true);
  await act(() => useAiSettingsStore.getState().loadSettings());
  await retryDraft();
  expect(persisted).toEqual({
    ...other,
    aiNovelist: {
      multilingualMode: true,
      sampling: { badwords: "second", top_a: 0.4 },
    },
  });
  expect(screen.queryByText("editor.status.unsaved")).toBeNull();
});

it("still detects after saving the typed path failed", async () => {
  await renderCategory();
  vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error("disk full"));
  const input = screen.getByDisplayValue("/old/codex");
  fireEvent.change(input, { target: { value: "/typed/codex" } });
  await act(async () => fireEvent.blur(input));
  expect(persisted.cli?.binaryPath).toBe("/old/codex");
  expect(toast.error).toHaveBeenCalledOnce();
  expect(input).toHaveValue("/typed/codex");
  expect(screen.getByText("editor.status.unsaved")).toBeVisible();
  const finish = detectLater();
  await act(async () => finish());
  expect(persisted.cli?.binaryPath).toBe("/detected/codex");
  expect(screen.queryByText("editor.status.unsaved")).toBeNull();
});

it("保存を続けて頼んだ時も最後に入力したパスで再試行できる", async () => {
  await renderCategory();
  const save = vi.mocked(api.saveAiSettings);
  save.mockImplementationOnce(save.getMockImplementation()!);
  save.mockRejectedValueOnce(new Error());
  const input = screen.getByDisplayValue("/old/codex");
  await act(async () => {
    for (const value of ["/first/codex", "/second/codex"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    }
  });
  expect(toast.error).toHaveBeenCalledOnce();
  expect(persisted.cli?.binaryPath).toBe("/first/codex");
  expect(input).toHaveValue("/second/codex");
  await act(async () => fireEvent.blur(input));
  expect(persisted.cli?.binaryPath).toBe("/second/codex");
  expect(toast.error).toHaveBeenCalledOnce();
});

it("announces detection and reloads models once the path has been saved", async () => {
  await renderCategory();
  const finish = detectLater();
  await act(async () => finish());
  expect(persisted.cli?.binaryPath).toBe("/detected/codex");
  await waitFor(() =>
    expect(toast.success).toHaveBeenCalledWith("settings.ai.detectedToast"),
  );
  expect(loadModels).toHaveBeenCalled();
});
