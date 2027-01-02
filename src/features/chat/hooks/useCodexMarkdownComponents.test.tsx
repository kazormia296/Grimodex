// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { cleanup, render, renderHook } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { useCodexMarkdownComponents } from "./useCodexMarkdownComponents";

const { state } = vi.hoisted(() => ({
  state: {
    entries: [] as unknown[],
  },
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: (select: (s: unknown) => unknown) =>
    select({ entries: state.entries }),
}));
vi.mock("@/features/editor/codexHighlightStore", () => ({
  useCodexHighlightStore: (select: (s: unknown) => unknown) =>
    select({ typeColorMap: {}, enabled: true }),
}));
vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: (select: (s: unknown) => unknown) =>
    select({ get: (_key: string, fallback: unknown) => fallback }),
}));

function renderMarkdown(text: string) {
  const { result } = renderHook(() => useCodexMarkdownComponents());
  return render(
    <ReactMarkdown components={result.current}>{text}</ReactMarkdown>,
  );
}

describe("チャットの Codex 強調（別名に文字でない値が混じる行）", () => {
  it("例外にならず描け、文字の別名だけを強調し、数字の 1 は強調しない", () => {
    state.entries = [
      {
        id: "mixed",
        name: "霞",
        type: "character",
        aliases: '["別名",1]',
        excludedAliases: "[]",
        contextMode: "mentioned",
      },
    ];
    const { container } = renderMarkdown("別名の人物。第1章の数字は 1 だけ。");
    const highlights = Array.from(
      container.querySelectorAll(".codex-highlight"),
    ).map((el) => el.textContent);
    expect(highlights).toEqual(["別名"]);
    expect(container.textContent).toContain("第1章");
    cleanup();
  });
});
