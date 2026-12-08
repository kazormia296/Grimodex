// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { Editor, type JSONContent } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { UNREADABLE_DOC } from "@/test-utils/detailNotationFixture";
import { useEditorStore } from "@/features/editor/editorStore";
import type { Snippet } from "@/features/snippets/api";
import { EditorContextMenu } from "./EditorContextMenu";

// 本文の右クリック →「スニペットから挿入…」の picker。preview と検索は、保存形式の生の
// 文字（JSON の記号や HTML のタグ）ではなく、本文の文字で行い、挿入は生のまま store へ渡す。

const h = vi.hoisted(() => ({
  entries: [] as unknown[],
  increment: vi.fn(() => Promise.resolve()),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, info: vi.fn(), error: h.toastError },
}));
vi.mock("@/features/codex/codexStore", () => {
  const state = {
    entries: [],
    create: vi.fn(),
    update: vi.fn(),
    requestSelectEntry: vi.fn(),
  };
  return {
    useCodexStore: Object.assign(
      (sel: (s: typeof state) => unknown) => sel(state),
      { getState: () => state },
    ),
  };
});
vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: { getState: () => ({ showPanel: vi.fn() }) },
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: (sel: (s: unknown) => unknown) =>
    sel({
      create: vi.fn(),
      get entries() {
        return h.entries;
      },
      loadEntries: async () => {},
      incrementUsageCount: h.increment,
    }),
}));
vi.mock("@/features/snippets/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/snippets/api")>()),
  incrementSnippetUsageCount: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/features/tree/store", () => ({
  useSceneStore: (sel: (s: { activeSceneId: string }) => unknown) =>
    sel({ activeSceneId: "scene-1" }),
}));
vi.mock("@/features/codex/api", () => ({ BUILTIN_CODEX_TYPES: ["character"] }));

const para = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const body = (...lines: string[]): JSONContent => ({
  type: "doc",
  content: lines.map(para),
});
const htmlOf = (...lines: string[]) =>
  serializeSnippet(centralSchema().nodeFromJSON(body(...lines)));

const snippet = (id: string, title: string, content: string): Snippet => ({
  id,
  projectId: "p1",
  title,
  content,
  tagsCache: null,
  contentSource: "ai",
  sceneId: null,
  sourceChatMessageId: "msg-1",
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
});

const JSON_BODY = JSON.stringify(body("一段落目の文", "二段落目の文"));
const PLAIN_BODY = "平文の一行目\n平文の二行目";
const HTML_BODY = htmlOf("ＨＴＭＬの一段落", "ＨＴＭＬの二段落");

let editor: Editor;

function Wrapper() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} data-testid="container">
      <EditorContextMenu editor={editor} containerRef={ref} />
    </div>
  );
}

async function openPicker() {
  render(<Wrapper />);
  fireEvent.contextMenu(screen.getByTestId("container"), {
    clientX: 100,
    clientY: 100,
  });
  fireEvent.click(await screen.findByText("スニペットから挿入…"));
  return screen.findByLabelText("スニペットを検索…");
}

beforeEach(() => {
  h.increment.mockClear();
  h.toastError.mockClear();
  h.toastSuccess.mockClear();
  h.entries = [
    snippet("s-json", "JSONの断片", JSON_BODY),
    snippet("s-plain", "平文の断片", PLAIN_BODY),
    snippet("s-html", "HTMLの断片", HTML_BODY),
  ];
  editor = new Editor({
    extensions: getEditorExtensions(),
    content: "<p>本文の末尾</p>",
  });
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  useEditorStore.setState({ editor });
});
afterEach(() => {
  useEditorStore.getState().clearInsertRange();
  useEditorStore.getState().setEditor(null);
  editor.destroy();
});

describe("EditorContextMenu の断片 picker", () => {
  it("preview は本文の文字（段落・改行は空白で結んだ 1 行）で、記号とタグは出ない", async () => {
    await openPicker();

    expect(screen.getByText("一段落目の文 二段落目の文")).toBeInTheDocument();
    expect(screen.getByText("平文の一行目 平文の二行目")).toBeInTheDocument();
    expect(
      screen.getByText("ＨＴＭＬの一段落 ＨＴＭＬの二段落"),
    ).toBeInTheDocument();
    const picker = screen.getByLabelText("スニペットを検索…").parentElement!;
    expect(picker.textContent).not.toContain('"type"');
    expect(picker.textContent).not.toContain("<p>");
  });

  it("preview は読んだ後の文字を 80 字で切る", async () => {
    h.entries = [
      snippet("s-long", "長い", JSON.stringify(body("あ".repeat(100)))),
    ];

    await openPicker();

    expect(screen.getByText("あ".repeat(80))).toBeInTheDocument();
    expect(screen.queryByText("あ".repeat(81))).not.toBeInTheDocument();
  });

  it("検索は本文の文字に当たり、JSON の記号や HTML のタグには当たらない", async () => {
    const search = await openPicker();

    fireEvent.change(search, { target: { value: "二段落目" } });
    expect(screen.getByText("JSONの断片")).toBeInTheDocument();
    expect(screen.queryByText("平文の断片")).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "ＨＴＭＬの二" } });
    expect(screen.getByText("HTMLの断片")).toBeInTheDocument();
    expect(screen.queryByText("JSONの断片")).not.toBeInTheDocument();

    // 保存形式の記号は本文ではない
    fireEvent.change(search, { target: { value: "paragraph" } });
    expect(screen.queryByText("JSONの断片")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "<p>" } });
    expect(screen.queryByText("HTMLの断片")).not.toBeInTheDocument();

    // 題名の検索は今まで通り
    fireEvent.change(search, { target: { value: "平文の断片" } });
    expect(screen.getByText("平文の断片")).toBeInTheDocument();
  });

  it("読めない本文の断片は、題名では探せるが、preview は空で、選んでも何も入らない", async () => {
    h.entries = [
      snippet("s-bad", "読めない断片", JSON.stringify(UNREADABLE_DOC)),
    ];
    const before = editor.getJSON();
    const search = await openPicker();
    expect(screen.queryByText(/futureBlock/)).not.toBeInTheDocument();
    expect(screen.queryByText(/未来の版/)).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "読めない" } });
    await act(async () => {
      fireEvent.click(screen.getByText("読めない断片"));
    });

    expect(editor.getJSON()).toEqual(before);
    expect(h.increment).not.toHaveBeenCalled();
    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledTimes(1);
  });

  for (const [form, content, lines] of [
    ["JSON", JSON_BODY, ["一段落目の文", "二段落目の文"]],
    ["平文", PLAIN_BODY, ["平文の一行目", "平文の二行目"]],
    ["HTML", HTML_BODY, ["ＨＴＭＬの一段落", "ＨＴＭＬの二段落"]],
  ] as const) {
    it(`${form} の断片を選ぶと、生の content を store へ渡し、本文に文字として入る`, async () => {
      const original = useEditorStore.getState().insertFromSnippet;
      const spy = vi.fn(original);
      useEditorStore.setState({ insertFromSnippet: spy });
      await openPicker();

      await act(async () => {
        fireEvent.click(
          screen.getByText(
            { JSON: "JSONの断片", 平文: "平文の断片", HTML: "HTMLの断片" }[
              form
            ],
          ),
        );
      });

      expect(spy).toHaveBeenCalledWith(
        expect.any(String),
        content,
        "ai",
        null,
        undefined,
        "msg-1",
        // 右クリックした区画のエディタを渡す。
        editor,
      );
      const inserted = ((editor.getJSON() as JSONContent).content ?? []).map(
        (block) => (block.content ?? []).map((n) => n.text).join(""),
      );
      expect(inserted).toEqual([`本文の末尾${lines[0]}`, lines[1]]);
      expect(h.toastSuccess).toHaveBeenCalledTimes(1);
      useEditorStore.setState({ insertFromSnippet: original });
    });
  }
});
