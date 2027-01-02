// @vitest-environment happy-dom
/**
 * 断片の削除（`snippetStore.remove`）からごみ箱への退避と、エディタへ戻すまで。
 * 本文は JSON のほか、平文と保存済み HTML（中央の保存形式）がある。
 */
import { originalContent } from "@/features/import/ai/aiImportContent";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { RubyNode } from "@/features/editor/RubyNode";
import { loadEditorDocument } from "@/features/editor/document/loadEditorDocument";
import { saveEditorDocument } from "@/features/editor/document/saveEditorDocument";
import {
  getSnippet,
  updateSnippet,
  type Snippet,
} from "@/features/snippets/api";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import * as treeApi from "@/features/tree/api";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { useTreeStore } from "@/features/tree/treeStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { restoreStructuralTrashItem } from "./api";
import { insertTrashItemIntoEditor } from "./editorInsert";
import { dispatchDrop } from "./pickupHandlers";
import { installSnippetBodyReader } from "./snippetBodyText";
import { useTrashBinStore } from "./trashBinStore";
import type { SnippetPayload, TrashItemData } from "./types";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/features/snippets/api", () => ({
  deleteSnippet: vi.fn(async () => ({
    changeEventUid: "e",
    maintenanceTransactionId: "m",
    undoJournalId: "journal-1",
  })),
  getSnippet: vi.fn(),
  updateSnippet: vi.fn(),
}));
vi.mock("./api", () => ({ restoreStructuralTrashItem: vi.fn() }));
vi.mock("@/features/snippets/search", () => ({ searchSnippets: vi.fn() }));
vi.mock("@/features/agent-writes/undoJournal", () => ({
  applyUndoJournal: vi.fn(),
}));
vi.mock(
  "@/features/editor/stickies/ownerStickyMemory",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createOwnerStickyMemory: () => ({
      capture: vi.fn(),
      captured: vi.fn(() => []),
      changedSinceCapture: vi.fn(async () => false),
      restore: vi.fn(),
    }),
  }),
);

type Captured = Parameters<
  ReturnType<typeof useTrashBinStore.getState>["enqueuePending"]
>[0];

// 本番の登録（main.tsx）と同じ関数を通す。呼んでいることは下の試験で固定する。
installSnippetBodyReader();

const originalEnqueue = useTrashBinStore.getState().enqueuePending;
const enqueue = vi.fn<(data: Captured, options: unknown) => void>();

beforeEach(() => {
  enqueue.mockReset();
  useTrashBinStore.setState({ enqueuePending: enqueue as never });
});
afterEach(() => {
  vi.restoreAllMocks();
  useTrashBinStore.setState({ enqueuePending: originalEnqueue });
});

async function removeSnippet(
  content: string,
  contentSource: string | null = "human",
): Promise<void> {
  useSnippetStore.setState({
    entries: [
      {
        id: "s1",
        projectId: "default-project",
        title: "題名",
        content,
        tagsCache: null,
        contentSource,
        sceneId: null,
        version: 0,
      } as unknown as Snippet,
    ],
  });
  await useSnippetStore.getState().remove("s1");
  expect(useSnippetStore.getState().entries).toHaveLength(0);
}

function trashItem(data: Captured): TrashItemData {
  return {
    ...data,
    id: "t1",
    charCount: 0,
    isInteresting: false,
    deletedAt: new Date().toISOString(),
  };
}

/** 退避された item を空のエディタへ戻した時の、段落ごとの文字。 */
function restoredLines(
  data: Captured,
  names: ReadonlyMap<string, string> = new Map(),
): {
  count: number;
  lines: string[];
  sources: string[];
} {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark, RubyNode],
    content: "<p></p>",
  });
  const count = insertTrashItemIntoEditor(editor, trashItem(data), names);
  const json = editor.getJSON();
  const sources: string[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === "authorship");
    sources.push((mark?.attrs.source as string) ?? "none");
  });
  editor.destroy();
  const lines = (json.content ?? []).map((block: JSONContent) =>
    (block.content ?? []).map((child) => child.text ?? "").join(""),
  );
  return { count, lines, sources };
}

const paragraph = (text: string) => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

describe("断片の削除はごみ箱に入り、戻すと本文の文字が入る", () => {
  it.each([
    {
      name: "平文",
      content: "一行目\n  字下げの二行目\n\n[注]: 四行目",
      preview: "一行目 字下げの二行目 [注]: 四行目",
      lines: ["一行目", "  字下げの二行目", "", "[注]: 四行目"],
    },
    {
      name: "CRLF の平文",
      content: "一行目\r\n二行目",
      preview: "一行目 二行目",
      lines: ["一行目", "二行目"],
    },
    {
      name: "doc でない「{」始まりの本文",
      content: '{"note":"AI の返事"}',
      preview: '{"note":"AI の返事"}',
      lines: ['{"note":"AI の返事"}'],
    },
    {
      name: "保存済み HTML",
      content:
        "<p>一行目<br>二行目</p><p></p><blockquote><p>引用</p></blockquote><ul><li><p>項目</p></li></ul>",
      preview: "一行目 二行目 引用 項目",
      lines: ["一行目", "二行目", "", "引用", "項目"],
    },
    {
      name: "ルビと装飾のある HTML",
      content:
        '<p>私の<ruby data-base="名前" data-annotation="なまえ">名前<rp>(</rp><rt>なまえ</rt><rp>)</rp></ruby>は<strong>太字</strong></p>',
      preview: "私の名前は太字",
      lines: ["私の名前は太字"],
    },
    {
      name: "ルビだけの HTML",
      content:
        '<p><ruby data-base="漢字" data-annotation="かんじ">漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby></p>',
      preview: "漢字",
      lines: ["漢字"],
    },
    {
      name: "mention のある HTML",
      content:
        '<p><span data-type="mention" class="mention" data-id="e1" data-label="アリス" data-mention-suggestion-char="@" data-role="mentioned" data-entry-id="e1">@アリス</span> と話す</p>',
      preview: "@アリス と話す",
      // 言及の今の名前は、挿入の時に名前の表から渡す（見えない言及は断る）。
      names: new Map([["e1", "アリス"]]),
      lines: ["@アリス と話す"],
    },
    {
      // JSON の断片の見え方は変えない（戻すと 1 行になる）。
      name: "JSON",
      content: JSON.stringify({
        type: "doc",
        content: [paragraph("一段落"), paragraph("二段落")],
      }),
      preview: "一段落 二段落",
      lines: ["一段落 二段落"],
    },
  ])("$name", async ({ content, preview, lines, names }) => {
    await removeSnippet(content);

    expect(enqueue).toHaveBeenCalledTimes(1);
    const [data] = enqueue.mock.calls[0];
    expect(data.subKind).toBe("snippet");
    expect(data.previewMeta).toMatchObject({ bodyPreview: preview });
    // 断片パネルへの復元はこの本文をそのまま書き戻す。
    expect((data.payload as SnippetPayload).body).toBe(content);

    const restored = restoredLines(data, names);
    expect(restored.lines).toEqual(lines);
    expect(restored.count).toBe([...lines.join("")].length);
    expect(new Set(restored.sources)).toEqual(new Set(["human"]));
  });

  it("文の途中へ複数行を戻すと、そこで段落が分かれる", async () => {
    await removeSnippet("一行目\n二行目");
    const [data] = enqueue.mock.calls[0];
    const editor = new Editor({
      extensions: [StarterKit, AuthorshipMark],
      content: "<p>前後</p>",
    });
    editor.commands.setTextSelection(2);

    expect(insertTrashItemIntoEditor(editor, trashItem(data))).toBe(6);
    expect(
      (editor.getJSON().content ?? []).map((block: JSONContent) =>
        (block.content ?? []).map((child) => child.text ?? "").join(""),
      ),
    ).toEqual(["前", "一行目", "二行目", "後"]);
    editor.destroy();
  });

  it("起動時に本文の読み手を登録する", () => {
    expect(readFileSync(resolve(__dirname, "../../main.tsx"), "utf8")).toMatch(
      /^installSnippetBodyReader\(\);$/m,
    );
  });

  it.each([
    ["空文字", ""],
    ["{}", "{}"],
    ["空白と改行だけの平文", "  \n\n　"],
    ["空の段落の HTML", "<p></p><p> </p>"],
    ["改行だけの HTML", "<p><br></p>"],
    ["空の doc", JSON.stringify({ type: "doc", content: [] })],
  ])("本文が空（%s）なら退避しない", async (_name, content) => {
    await removeSnippet(content);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

it("出典の場面を消してから断片を削除・復元しても、開いて本文を編集できる", async () => {
  const projectId = "default-project";
  const scene = makeNodeData({ id: "source", projectId });
  const snippet: Snippet = {
    id: "original",
    projectId,
    title: "題名",
    content: "本文",
    sceneId: scene.id,
    sourceChatMessageId: null,
    tagsCache: null,
    usageCount: 0,
    version: 0,
    createdAt: scene.createdAt,
    updatedAt: scene.updatedAt,
  };
  useSnippetStore.setState({ entries: [snippet] });
  useTreeStore.setState({ projectId, nodes: [scene], scenes: [scene] });
  vi.spyOn(treeApi, "loadTreeNodeRestoreSnapshot").mockResolvedValueOnce({
    content: "{}",
    sourceUri: null,
    sourceMtime: null,
    restoreState: { unplacedBeatsDoc: "[]" },
  });
  vi.spyOn(treeApi, "deleteNode").mockResolvedValueOnce({
    changeEventUid: "delete",
    maintenanceTransactionId: "transaction",
    deletedIds: [scene.id],
  });
  await useTreeStore.getState().deleteNode(scene.id, {
    confirmed: CONFIRMED_IN_EXISTING_DIALOG,
  });
  expect(useTreeStore.getState().nodes).toEqual([]);
  enqueue.mockClear();
  await useSnippetStore.getState().remove(snippet.id);
  expect(enqueue).toHaveBeenCalledTimes(1);
  const item = trashItem(enqueue.mock.calls[0][0]);
  expect(item.payload).toMatchObject({ sceneId: scene.id, body: "本文" });

  // Native は出典が無ければ紐づけだけを外し、新しい ID で断片を戻す。
  const restored = {
    ...snippet,
    id: "restored-snippet:t1",
    content: (item.payload as SnippetPayload).body,
    sceneId: null,
  };
  vi.mocked(restoreStructuralTrashItem).mockResolvedValueOnce({
    newId: restored.id,
    brokenLinks: ["scene"],
  });
  const result = await dispatchDrop(
    item,
    {
      id: "snippets",
      kind: "snippets-panel",
      rect: () => null,
      accepts: () => true,
      onDrop: async () => {},
    },
    { x: 0, y: 0 },
  );
  if (!result.ok) throw new Error(result.reason);
  vi.mocked(getSnippet).mockImplementationOnce(async (project, id) =>
    project === projectId && id === restored.id ? restored : undefined,
  );
  const { binding, content } = await loadEditorDocument({
    kind: "snippet",
    id: result.newId,
  });
  const editor = new Editor({ extensions: [StarterKit], content });
  try {
    expect(editor.getText()).toBe("本文");
    editor.commands.insertContentAt(3, "を編集");
    vi.mocked(updateSnippet).mockImplementationOnce(async (_, id, data) => ({
      ...restored,
      id,
      ...data,
      version: 1,
      __writeReceipt: { changeEventUid: "edit", maintenanceTransactionId: "m" },
    }));
    await saveEditorDocument(binding, editor.state.doc);
    expect(updateSnippet).toHaveBeenCalledWith(
      projectId,
      restored.id,
      { content: "<p>本文を編集</p>" },
      { baseVersion: 0 },
    );
  } finally {
    editor.destroy();
  }
});

it("ルビだけの JSON の断片は、ごみ箱に残り、本文がそのまま書き戻される", async () => {
  const content = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
        ],
      },
    ],
  });
  await removeSnippet(content);

  expect(enqueue).toHaveBeenCalledTimes(1);
  const [data] = enqueue.mock.calls[0];
  expect(data.previewMeta).toMatchObject({ bodyPreview: "漢字" });
  expect((data.payload as SnippetPayload).body).toBe(content);
  // エディタへ落とす経路は、親文字と読みをルビとして入れ直す（editorInsert.test.ts で確かめる）。
});

describe("戻した文字は、断片の source を保つ", () => {
  const forms = [
    ["平文の複数行", "一行目\n二行目"],
    ["平文の 1 行", "一行"],
    ["保存済み HTML", "<p>一段落</p><p>二段落</p>"],
    ["JSON", JSON.stringify({ type: "doc", content: [paragraph("本文")] })],
  ];

  it.each(
    forms.flatMap(([form, content]) =>
      (
        [
          ["ai", "ai"],
          ["human", "human"],
          [null, "human"],
        ] as const
      ).map(([stored, restored]) => ({ form, content, stored, restored })),
    ),
  )(
    "$form: contentSource=$stored は $restored で入る",
    async ({ content, stored, restored }) => {
      await removeSnippet(content, stored);
      const [data] = enqueue.mock.calls[0];
      expect((data.payload as SnippetPayload).contentSource).toBe(stored);

      const result = restoredLines(data);
      expect(result.count).toBeGreaterThan(0);
      expect(new Set(result.sources)).toEqual(new Set([restored]));
    },
  );

  it("取り込んだ断片（本文の印が unknown）は、列が human でも human で入れない", async () => {
    await removeSnippet(originalContent(["台詞"], "text"), "human");
    const result = restoredLines(enqueue.mock.calls[0]![0]);
    expect(new Set(result.sources)).toEqual(new Set(["unknown"]));
  });

  // 退避の中身は JSON の文字列で残るので、型の外の形も読み戻る。
  it.each([
    { name: "contentSource の項目が無い", extra: {}, restored: "human" },
    {
      name: "unknown",
      extra: { contentSource: "unknown" },
      restored: "unknown",
    },
    {
      name: "知らない値",
      extra: { contentSource: "mixed" },
      restored: "human",
    },
  ])("ごみ箱の項目（$name）は $restored で入る", ({ extra, restored }) => {
    const data = {
      projectId: "p",
      kind: "structure-item",
      subKind: "snippet",
      originSceneId: null,
      originCodexId: null,
      previewText: "題名",
      previewMeta: null,
      payload: { originalId: "s1", title: "題名", body: "本文", ...extra },
    } as unknown as Captured;

    expect(restoredLines(data).sources).toEqual([restored]);
  });
});
