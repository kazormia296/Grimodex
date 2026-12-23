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
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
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
  saveAiSettings: vi.fn(),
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
  render(
    <RuntimeCapabilitiesProvider target="electron">
      <AiCategory />
    </RuntimeCapabilitiesProvider>,
  );
  await screen.findByRole("button", { name: "settings.ai.autoDetect" });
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

it("still detects after saving the typed path failed", async () => {
  const { saveSettings } = useAiSettingsStore.getState();
  // パス欄の保存は結果を待たないので、ここで失敗を受け止める。
  useAiSettingsStore.setState({
    saveSettings: (next) => saveSettings(next).catch(() => false),
  });
  try {
    await renderCategory();
    vi.mocked(api.saveAiSettings).mockRejectedValueOnce(new Error("disk full"));
    const input = screen.getByDisplayValue("/old/codex");
    fireEvent.change(input, { target: { value: "/typed/codex" } });
    await act(async () => {
      fireEvent.blur(input);
    });
    expect(persisted.cli?.binaryPath).toBe("/old/codex");
    const finish = detectLater();
    await act(async () => finish());
    expect(persisted.cli?.binaryPath).toBe("/detected/codex");
  } finally {
    useAiSettingsStore.setState({ saveSettings });
  }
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
