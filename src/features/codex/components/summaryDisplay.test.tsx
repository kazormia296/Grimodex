// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import type { CodexEntry } from "../api";
import { searchCodexEntries } from "../search";
import { CodexCommandPalette } from "./CodexCommandPalette";
import { EntryCard } from "./EntryCard";

vi.mock("../search", () => ({ searchCodexEntries: vi.fn() }));

const plain = "テストの概要";
const entry: CodexEntry = {
  id: "entry-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "テスト項目",
  summary: summaryDocFromPlain(plain),
  content: "{}",
  icon: null,
  aliases: null,
  excludedAliases: null,
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("Codex の概要表示", () => {
  it("EntryCard は保存文書を平文で表示する", () => {
    const { container } = render(
      <EntryCard
        entry={entry}
        isSelected={false}
        onSelect={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(screen.getByText(plain)).toBeInTheDocument();
    expect(container.textContent).not.toContain('"type":"doc"');
  });

  it("コマンドパレットは概要を平文で表示し、選択時は元の行を渡す", async () => {
    vi.mocked(searchCodexEntries).mockResolvedValue([entry]);
    const onSelect = vi.fn();
    const { container } = render(
      <CodexCommandPalette onSelect={onSelect} onClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId("codex-command-input"), {
      target: { value: "テスト" },
    });

    expect(await screen.findByText(plain)).toBeInTheDocument();
    expect(container.textContent).not.toContain('"type":"doc"');
    fireEvent.click(screen.getByTestId("codex-command-result-entry-1"));
    expect(onSelect).toHaveBeenCalledWith(entry);
    expect(entry.summary).toBe(summaryDocFromPlain(plain));
  });
});
