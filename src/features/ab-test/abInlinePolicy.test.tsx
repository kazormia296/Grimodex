// @vitest-environment happy-dom
//
// 本文の A/B は、本文書き込みがオフ・方針が壊れた・未読込の作品では送信しない。
// 方針の門（policyGuard）と作品の store は実物を使い、送信だけを差し替える。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

const h = vi.hoisted(() => ({
  getNode: vi.fn(),
  invoke: vi.fn(),
  mark: vi.fn(),
  streamInlineAiText: vi
    .fn<
      typeof import("@/features/editor/beat/streamInlineAiText").streamInlineAiText
    >()
    .mockResolvedValue({ ok: true, text: "案" }),
}));

vi.mock("@/features/tree/api", () => ({ getNode: h.getNode }));
vi.mock("@/lib/tauri", () => ({
  invoke: h.invoke,
  listen: async () => () => {},
}));
vi.mock("@/features/editor/beat/streamInlineAiText", () => ({
  streamInlineAiText: h.streamInlineAiText,
}));
vi.mock("./api", () => ({
  createAbRun: vi.fn(async () => ({ id: "rec-1" })),
  setAbRunChosen: vi.fn(async () => undefined),
}));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: vi.fn(() => "/workspace"),
  beginAiAuditExecution: async (input: object) => ({
    ...input,
    executionId: "execution",
    startedAt: 1,
  }),
  markAiAuditDispatched: h.mark,
  cancelAiAuditExecution: vi.fn(),
  beginAiAuditExecutionInWorkspace: vi.fn(
    async (input: Record<string, unknown>) => ({
      ...input,
      expectedWorkspacePath: "/workspace",
      operationId: input.operationId ?? "operation-test",
      executionId: crypto.randomUUID(),
      parentExecutionId: null,
      startedAt: 1,
    }),
  ),
  cacheHitAiAuditExecution: vi.fn(async () => undefined),
}));

import i18next from "@/lib/i18n";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { InlineAIPalette } from "@/features/editor/inlineAi/InlineAIPalette";
import { useProjectStore } from "@/features/project/projectStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { Project } from "@/features/project/api";
import type { Editor } from "@tiptap/react";
import { AbInlineDialog } from "./AbInlineDialog";
import { setInlineAiCodexSources } from "@/features/editor/inlineAi/inlineAiBodySources";
import { bindInlineAiPrompt } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { createAbRun } from "./api";
import {
  snapshotAiAuditWorkspacePath,
  cacheHitAiAuditExecution,
  cancelAiAuditExecution,
} from "@/features/ai-audit/api";

const hidden = { nodeType: "note", contextMode: "hidden" };

// 実行の結果が画面に出るまでは、混んだ機械だと Testing Library の既定では足りない。
const UI_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 60_000 });

const PROJECT_ID = "project-ab";

function policy(bodyWrite: boolean): string {
  return JSON.stringify({
    preset: "custom",
    toggles: {
      chat: true,
      bodyWrite,
      analysis: true,
      structureWrite: true,
      knowledgeWrite: true,
    },
  });
}

/** undefined は「一覧に無い（未読込の）作品」。 */
function setProjectPolicy(aiPolicy: string | undefined) {
  publishCurrentProjectId(PROJECT_ID);
  useProjectStore.setState({
    currentProjectId: PROJECT_ID,
    projects:
      aiPolicy === undefined ? [] : [{ id: PROJECT_ID, aiPolicy } as Project],
  });
}

const STOPPED: Array<[string, string | undefined, string]> = [
  ["本文書き込みがオフの作品", policy(false), "aiPolicy.disabledReason.policy"],
  ["方針が壊れた作品", "{broken", "aiPolicy.disabledReason.invalidPolicy"],
  ["未読込の作品", undefined, "aiPolicy.disabledReason.projectUnavailable"],
];

beforeEach(() => {
  vi.clearAllMocks();
  h.getNode.mockResolvedValue({ nodeType: "note", contextMode: "always" });
  vi.spyOn(toast, "info").mockImplementation(() => "");
  vi.spyOn(toast, "error").mockImplementation(() => "");
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, model: "model-a" },
    hasApiKey: true,
  });
  useSettingsStore.setState({
    cache: {
      ...useSettingsStore.getState().cache,
      "abTest.defaultModelB": "model-b",
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
});

describe("本文 A/B の比較画面と利用方針", () => {
  async function pressRun(tree = false) {
    const user = userEvent.setup();
    const message = { role: "user", content: "続き" };
    setInlineAiCodexSources(message, { summaries: new Map() });
    render(
      <AbInlineDialog
        open
        onOpenChange={() => {}}
        projectId={PROJECT_ID}
        messages={bindInlineAiPrompt(
          [message],
          tree ? { kind: "tree", id: "n", storage: "database" } : null,
        )}
        onAdopt={() => {}}
      />,
    );
    const run = screen.getByRole("button", { name: i18next.t("abTest.run") });
    expect(run).toHaveProperty("disabled", false);
    await user.click(run);
  }

  it.each(["続行", "StrictMode", "閉じる", "unmount", "文書変更"])(
    "保存設定の確認中の A/B 実行: %s",
    async (mode) => {
      setProjectPolicy(policy(true));
      const messages = bindInlineAiPrompt([{ role: "user", content: "続き" }], {
        kind: "tree",
        id: "n",
        storage: "database",
      });
      const dialog = (open: boolean, request = messages) => (
        <AbInlineDialog
          open={open}
          projectId={PROJECT_ID}
          messages={request}
          onAdopt={() => {}}
          onOpenChange={() => {}}
        />
      );
      const view = render(
        mode === "StrictMode" ? (
          <StrictMode>{dialog(true)}</StrictMode>
        ) : (
          dialog(true)
        ),
      );
      let release!: () => void;
      h.getNode.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      const button = screen.getByRole("button", {
        name: i18next.t("abTest.run"),
      });
      await userEvent.click(button);
      expect(h.getNode).toHaveBeenCalledOnce();
      await userEvent.click(button);
      if (mode === "閉じる") view.rerender(dialog(false));
      if (mode === "unmount") view.unmount();
      if (mode === "文書変更") view.rerender(dialog(true, [...messages]));
      await act(async () => {
        release();
      });
      if (mode === "続行" || mode === "StrictMode") {
        await waitFor(() => expect(createAbRun).toHaveBeenCalledOnce());
        expect(h.streamInlineAiText).toHaveBeenCalledTimes(2);
        expect(button).toBeEnabled();
      } else {
        expect(snapshotAiAuditWorkspacePath).not.toHaveBeenCalled();
        expect(h.streamInlineAiText).not.toHaveBeenCalled();
        expect(createAbRun).not.toHaveBeenCalled();
      }
    },
  );

  it("再実行の確認中は構成変更と採用と実行を無効にする", async () => {
    setProjectPolicy(policy(true));
    await pressRun(true);
    await waitFor(() => expect(createAbRun).toHaveBeenCalledOnce());
    const controls = [
      document.querySelector("textarea"),
      screen.getByRole("button", { name: i18next.t("abTest.removeSlot") }),
      ...screen.getAllByRole("button", { name: i18next.t("abTest.adopt") }),
      screen.getByRole("button", { name: i18next.t("abTest.run") }),
    ];
    for (const control of controls) expect(control).toBeEnabled();
    let release!: () => void;
    h.getNode.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await userEvent.click(controls.at(-1)!);
    for (const control of controls) expect.soft(control).toBeDisabled();
    await act(async () => {
      release();
    });
    await waitFor(() => expect(createAbRun).toHaveBeenCalledTimes(2));
  });

  it.each(["全枠", "一部"])(
    "%sを再利用する実行も監査と履歴の前に設定を確認する",
    async (mode) => {
      setProjectPolicy(policy(true));
      await pressRun(true);
      await waitFor(() => expect(createAbRun).toHaveBeenCalledOnce());
      if (mode === "一部")
        await userEvent.type(document.querySelector("textarea")!, "追記");
      h.getNode.mockResolvedValue(hidden);
      vi.clearAllMocks();
      await userEvent.click(
        screen.getByRole("button", { name: i18next.t("abTest.run") }),
      );
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          i18next.t("inlineAi.noteHidden"),
          { id: "inlineAi.noteHidden" },
        ),
      );
      expect(snapshotAiAuditWorkspacePath).not.toHaveBeenCalled();
      expect(cacheHitAiAuditExecution).not.toHaveBeenCalled();
      expect(createAbRun).not.toHaveBeenCalled();
      expect(h.streamInlineAiText).not.toHaveBeenCalled();
    },
  );

  it("枠の設定確認中に本文書き込みがオフになれば送らない", async () => {
    setProjectPolicy(policy(true));
    h.getNode.mockImplementationOnce(async () => {
      setProjectPolicy(policy(false));
      return { nodeType: "scene" };
    });
    const { createInlineAbDispatcher } = await import("./abDispatchers");
    const result = await createInlineAbDispatcher(PROJECT_ID)(
      bindInlineAiPrompt([{ role: "user", content: "本文" }], {
        kind: "tree",
        id: "n",
        storage: "database",
      }),
      {},
      {
        slotIndex: 0,
        projectId: PROJECT_ID,
        operationId: "op",
        expectedWorkspacePath: "/workspace",
        configFingerprint: "config",
      },
    );
    expect(result.ok).toBe(false);
    expect(h.streamInlineAiText).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "IPC 直前の除外は比較欄にもノートの理由を出す（監査取消し失敗: %s）",
    async (reject) => {
      setProjectPolicy(policy(true));
      if (reject)
        vi.mocked(cancelAiAuditExecution).mockRejectedValueOnce(
          new Error("audit unavailable"),
        );
      const { streamInlineAiText } = await vi.importActual<
        typeof import("@/features/editor/beat/streamInlineAiText")
      >("@/features/editor/beat/streamInlineAiText");
      h.streamInlineAiText.mockImplementationOnce(streamInlineAiText);
      h.mark.mockImplementationOnce(async () => {
        h.getNode.mockResolvedValue(hidden);
      });
      await pressRun(true);
      await waitFor(
        () =>
          expect(
            screen.getAllByText(i18next.t("inlineAi.noteHidden"), {
              exact: false,
            }),
          ).toHaveLength(2),
        UI_WAIT,
      );
      expect(h.invoke).not.toHaveBeenCalled();
      expect(createAbRun).not.toHaveBeenCalled();
    },
  );

  it.each(STOPPED)("%s では送信せず理由を出す", async (_name, raw, key) => {
    setProjectPolicy(raw);
    await pressRun();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.streamInlineAiText).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(i18next.t(key));
  });

  it.each([
    ["本文書き込みがオフになった", policy(false), "policy"],
    ["方針が壊れた", "{broken", "invalidPolicy"],
  ])(
    "1 枠目の応答を待つ間に%sら、2 枠目は送らず理由を列に出す",
    async (_name, raw, reason) => {
      setProjectPolicy(policy(true));
      h.streamInlineAiText.mockImplementationOnce(async () => {
        setProjectPolicy(raw);
        return { ok: true, text: "案" };
      });
      await pressRun();
      expect(
        await screen.findByText(
          i18next.t(`aiPolicy.disabledReason.${reason}`),
          { exact: false },
          UI_WAIT,
        ),
      ).toBeTruthy();
      expect(h.streamInlineAiText).toHaveBeenCalledTimes(1);
    },
  );

  it("本文書き込みがオンの作品は 2 枠とも送る", async () => {
    setProjectPolicy(policy(true));
    await pressRun();
    await waitFor(() => expect(h.streamInlineAiText).toHaveBeenCalledTimes(2));
  });
});

describe("インライン AI パレットの A/B ボタンと利用方針", () => {
  function renderPalette() {
    render(
      <InlineAIPalette
        editor={{} as Editor}
        open
        onClose={() => {}}
        onSubmit={() => {}}
        onSubmitAb={() => {}}
      />,
    );
  }

  it.each(STOPPED.slice(0, 2))("%s では A/B ボタンを出さない", (_name, raw) => {
    setProjectPolicy(raw);
    renderPalette();
    expect(screen.queryByRole("button", { name: "A/B" })).toBeNull();
  });

  it("本文書き込みがオンの作品では A/B ボタンを出す", () => {
    setProjectPolicy(policy(true));
    renderPalette();
    expect(screen.getByRole("button", { name: "A/B" })).toBeTruthy();
  });
});
