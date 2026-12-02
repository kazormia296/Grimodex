// @vitest-environment happy-dom
//
// 本文の A/B は、本文書き込みがオフ・方針が壊れた・未読込の作品では送信しない。
// 方針の門（policyGuard）と作品の store は実物を使い、送信だけを差し替える。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

const h = vi.hoisted(() => ({
  streamInlineAiText: vi.fn(
    async (): Promise<{ ok: true; text: string }> => ({
      ok: true,
      text: "案",
    }),
  ),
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
  h.streamInlineAiText.mockClear();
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
  async function pressRun() {
    const user = userEvent.setup();
    render(
      <AbInlineDialog
        open
        onOpenChange={() => {}}
        projectId={PROJECT_ID}
        messages={[{ role: "user", content: "続き" }]}
        onAdopt={() => {}}
      />,
    );
    const run = screen.getByRole("button", { name: i18next.t("abTest.run") });
    expect(run).toHaveProperty("disabled", false);
    await user.click(run);
  }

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
