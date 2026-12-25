// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AddToMapPickerDialog } from "./AddToMapPickerDialog";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import type { Snippet } from "@/features/snippets/api";

vi.mock("./mapApi", () => ({ upsertNodePosition: vi.fn() }));
const row = (id: string, content: string, title = ""): Snippet => ({
  id,
  projectId: "p1",
  title,
  content,
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01",
  updatedAt: "2025-01-01",
});

describe("AddToMapPickerDialog snippet labels", () => {
  beforeEach(() => useSnippetStore.setState({ entries: [] }));
  function setup(entries: Snippet[]) {
    useSnippetStore.setState({ entries });
    render(
      <AddToMapPickerDialog
        boardId="b1"
        initialType="snippet"
        getSpawnPosition={() => ({ x: 0, y: 0 })}
        onClose={vi.fn()}
      />,
    );
  }
  it("uses plain text for untitled HTML and filters by it", () => {
    setup([row("s1", "<p><span>朝の雨が上がった。</span>傘を閉じる。</p>")]);
    expect(
      screen.getByRole("button", { name: "朝の雨が上がった。傘を閉じる。" }),
    ).toBeInTheDocument();
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "傘" } });
    expect(
      screen.getByRole("button", { name: "朝の雨が上がった。傘を閉じる。" }),
    ).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "span" } });
    expect(screen.getByText("一致するものがありません")).toBeInTheDocument();
  });
  it("renders JSON snippets as plain text", () => {
    const content = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "一行目" }] },
        { type: "paragraph", content: [{ type: "text", text: "二行目" }] },
      ],
    });
    setup([row("s1", content)]);
    expect(
      screen.getByRole("button", { name: "一行目\n二行目" }),
    ).toBeInTheDocument();
  });

  it("shows the empty label for empty HTML", () => {
    setup([row("s1", "<p></p>")]);
    expect(screen.getByRole("button", { name: "(空)" })).toBeInTheDocument();
  });
  it("keeps titled snippet labels and search", () => {
    setup([row("s1", "<p>本文</p>", "題")]);
    expect(screen.getByRole("button", { name: "題" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "題" } });
    expect(screen.getByRole("button", { name: "題" })).toBeInTheDocument();
  });
});
