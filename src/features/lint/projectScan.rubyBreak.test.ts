// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { buildLintDecorations } from "@/features/editor/LintDecorationPlugin";
import { RubyNode } from "@/features/editor/RubyNode";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useEditorStore } from "@/features/editor/editorStore";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { buildOffsetMap, pmPosToStrOffset } from "@/features/editor/offsetMap";
import { fixIssue } from "@/features/kouetsu/triage/issueActions";
import { fromLintDiagnostic } from "@/features/kouetsu/triage/issueModel";
import * as treeApi from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import * as bridge from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { applyAllLintFixes, jumpToDiagnostic } from "./lintActions";
import { useLintConfigStore } from "./lintConfigStore";
import { useLintProjectStore } from "./lintProjectStore";
import { buildBlocksFromJson } from "./projectScan";
import type { Diagnostic, Utf16Range, WireLintBlock } from "./types";

vi.mock("./useLinter", () => ({ runLintNow: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

// 親文字の中と直後に同じ「川」を置き、置換対象の文字列だけでは区別できなくする。
function scene(
  afterRuby = "川隣",
  afterBreak = "行末",
  next = "次段誤記",
  base = "山川𠮷",
) {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "前" },
          {
            type: "ruby",
            attrs: { base, annotation: "やまかわよし" },
          },
          { type: "text", text: afterRuby },
          { type: "hardBreak" },
          { type: "text", text: afterBreak },
        ],
      },
      { type: "paragraph", content: [{ type: "text", text: next }] },
    ],
  };
}

const sceneId = "scene";
let editor: Editor;
beforeEach(() => {
  editor = new Editor({ extensions: [StarterKit, RubyNode], content: scene() });
  const key = encodeDocumentKey({
    kind: "tree",
    id: sceneId,
    storage: "database",
  });
  editor.on(
    "destroy",
    registerEditorDocument(editor, () => key),
  );
  useEditorStore.getState().setEditor(editor);
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  publishCurrentProjectId("project");
  useTreeStore.setState({ activeSceneId: sceneId });
  useLintConfigStore.setState({ isLoaded: true });
  vi.spyOn(treeApi, "listNodes").mockResolvedValue([
    { id: sceneId, nodeType: "scene", title: "場面" } as treeApi.TreeNodeLite,
  ]);
  vi.spyOn(treeApi, "loadSceneContents").mockImplementation(
    async () => new Map([[sceneId, JSON.stringify(editor.getJSON())]]),
  );
});

afterEach(() => {
  useEditorStore.getState().setEditor(null);
  editor.destroy();
  useLintProjectStore.getState().clear();
  useLintConfigStore.setState({ isLoaded: false });
  useTreeStore.setState({ activeSceneId: "" });
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("全章走査の段落開始位置と本文がルビ・改行を含む offsetMap と一致する", () => {
  const map = buildOffsetMap(editor.state.doc);
  const { blocks, sceneText } = buildBlocksFromJson(JSON.stringify(scene()));
  expect(blocks.map((b) => b.str_offset_start)).toEqual(
    map.blocks.map((b) => b.strOffsetStart),
  );
  expect(blocks.map((b) => b.text)).toEqual(map.blocks.map((b) => b.text));
  expect(sceneText).toBe("前山川𠮷川隣\n行末\n次段誤記");
});

function oneChar(start: number): Utf16Range {
  return { start, end: start + 1 };
}

type Locate = (text: string, next: WireLintBlock) => Utf16Range;

function diagnostic(range: Utf16Range, replacement = "正"): Diagnostic {
  return {
    rule_id: "test/replace",
    message: "指摘",
    severity: "warning",
    range,
    fix: { range, label: "修正", replacement },
  };
}

async function scan(lint: (text: string, next: WireLintBlock) => Diagnostic[]) {
  // lint_text に実際に渡されたブロックから指摘の場面内位置を返す。
  vi.spyOn(bridge, "invoke").mockImplementation(async (_, args) => {
    const [first, next] = args?.blocks as WireLintBlock[];
    return {
      diagnostics: lint(first.text, next),
      warnings: [],
      computed_at: 1,
    };
  });
  await useLintProjectStore.getState().start("project");
  return useLintProjectStore.getState().scenes[0].diagnostics;
}

function fix(diag: Diagnostic) {
  return fixIssue(fromLintDiagnostic(sceneId, 0, diag));
}

it.each<[string, Locate, ReturnType<typeof scene> | null]>([
  ["親文字の中", (text) => oneChar(text.indexOf("川")), null],
  [
    "親文字をまたぐ範囲",
    (text) => ({ start: 0, end: text.lastIndexOf("川") + 1 }),
    null,
  ],
  ["ルビの直後", (text) => oneChar(text.lastIndexOf("川")), scene("正隣")],
  [
    "改行の直後",
    (text) => oneChar(text.indexOf("行")),
    scene(undefined, "正末"),
  ],
  [
    "後ろの段落",
    (_, next) => oneChar(next.str_offset_start + next.text.indexOf("誤")),
    scene(undefined, undefined, "次段正記"),
  ],
])("%sの指摘を修正してもルビと隣の文字を保つ", async (_, locate, expected) => {
  const [diag] = await scan((text, next) => [diagnostic(locate(text, next))]);
  const applied = await fix(diag);
  expect.soft(editor.getJSON()).toEqual(expected ?? scene());
  expect(applied).toBe(expected !== null);
});

it.each([
  { start: 0, end: 2 },
  { start: 2, end: 6 },
  { start: 3, end: 3 },
])(
  "親文字の途中を端にする [$start, $end) は指摘を残して理由を知らせる",
  async (range) => {
    const [diag] = await scan(() => [diagnostic(range)]);
    expect(await fix(diag)).toBe(false);
    expect(editor.getJSON()).toEqual(scene());
    expect(useLintProjectStore.getState().scenes[0].diagnostics).toEqual([
      diag,
    ]);
    expect(toast.error).toHaveBeenCalledWith("置換できませんでした", {
      description:
        "ルビの付いた文字の一部だけが対象のため、自動で置き換えられません。",
    });
  },
);

it("親文字内の指摘の下線とジャンプは隣の文字でなくルビを指す", async () => {
  const [diag] = await scan((text) => [
    diagnostic(oneChar(text.indexOf("川"))),
  ]);
  const { doc } = editor.state;
  expect(buildLintDecorations(doc, [diag]).find()).toMatchObject([
    { from: 2, to: 3 },
  ]);
  jumpToDiagnostic(editor, diag);
  expect(editor.state.selection).toMatchObject({ from: 2, to: 3 });
  expect(pmPosToStrOffset(buildOffsetMap(doc), 3)).toBe(5);
});

it("段落末の親文字全体を置換しても読みと次の段落を残す", async () => {
  const original = scene();
  original.content[0].content.splice(2);
  editor.commands.setContent(original);
  const [diag] = await scan((text) => [
    diagnostic({ start: 1, end: text.length }, "山川吉"),
  ]);
  expect(await fix(diag)).toBe(true);
  const expected = scene(undefined, undefined, undefined, "山川吉");
  expected.content[0].content.splice(2);
  expect(editor.getJSON()).toEqual(expected);
});

it("親文字をまたぐ置換で両側を直し、読みを元の親文字に残す", async () => {
  const [diag] = await scan((text) => [
    diagnostic({ start: 0, end: text.lastIndexOf("川") + 1 }, "手前山川𠮷正"),
  ]);
  expect(await fix(diag)).toBe(true);
  const expected = scene("正隣");
  expected.content[0].content[0].text = "手前";
  expect(editor.getJSON()).toEqual(expected);
});

it("複数の候補があり読みの位置を決められない置換はしない", async () => {
  const [diag] = await scan((text) => [
    diagnostic({ start: 0, end: text.lastIndexOf("川") + 1 }, "山川𠮷と山川𠮷"),
  ]);
  expect(await fix(diag)).toBe(false);
  expect(editor.getJSON()).toEqual(scene());
});

it("親文字と段内改行を含む置換でもルビと改行を残す", async () => {
  const [diag] = await scan((text) => [
    diagnostic({ start: 1, end: text.indexOf("行") + 1 }, "山川𠮷正隣\n次"),
  ]);
  expect(await fix(diag)).toBe(true);
  expect(editor.getJSON()).toEqual(scene("正隣", "次末"));
});

function nextFix(next: WireLintBlock) {
  return diagnostic(oneChar(next.str_offset_start + next.text.indexOf("誤")));
}

function twoFixes(text: string, next: WireLintBlock) {
  return [diagnostic(oneChar(text.lastIndexOf("川")), "長い"), nextFix(next)];
}

it("長さが変わる修正に続く2件目は再走査後の位置で直す", async () => {
  const [first, oldSecond] = await scan(twoFixes);
  expect(await fix(first)).toBe(true);
  expect(await fix(oldSecond)).toBe(false);
  expect(editor.getJSON()).toEqual(scene("長い隣"));
  const [second] = await scan((_, next) => [nextFix(next)]);
  expect(second.range.start).toBe(oldSecond.range.start + 1);
  expect(await fix(second)).toBe(true);
  expect(editor.getJSON()).toEqual(scene("長い隣", undefined, "次段正記"));
});

it("一括でも親文字内の同じ字を除き、前後の2件をずらさず直す", async () => {
  const diagnostics = await scan((text, next) => [
    diagnostic(oneChar(text.indexOf("川")), "別"),
    ...twoFixes(text, next),
  ]);
  applyAllLintFixes(editor, sceneId, diagnostics);
  expect(editor.getJSON()).toEqual(scene("長い隣", undefined, "次段正記"));
  expect(toast.error).toHaveBeenCalledOnce();
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getJSON()).toEqual(scene());
});

it("一括の2件目の実範囲に走査対象外の本文があれば全件を書き込まない", async () => {
  const diagnostics = await scan((text, next) => [
    diagnostic(oneChar(text.lastIndexOf("川"))),
    diagnostic({ start: text.indexOf("末"), end: next.str_offset_start + 1 }),
  ]);
  const { content } = scene();
  editor.commands.setContent({
    type: "doc",
    content: [
      content[0],
      { type: "codeBlock", content: [{ type: "text", text: "別の文" }] },
      content[1],
    ],
  });
  const before = editor.state.doc;
  const map = buildOffsetMap(before);
  expect(map.blocks.map((block) => block.text).join("\n")).toBe(
    useLintProjectStore.getState().scenes[0].sceneText,
  );
  applyAllLintFixes(editor, sceneId, diagnostics);
  expect(editor.state.doc).toBe(before);
});

it("走査後に対象が変われば古い指摘は単独でも一括でも適用しない", async () => {
  const diagnostics = await scan(twoFixes);
  const changed = scene("河隣");
  editor.commands.setContent(changed);
  expect(await fix(diagnostics[0])).toBe(false);
  applyAllLintFixes(editor, sceneId, diagnostics);
  expect(editor.getJSON()).toEqual(changed);
});
