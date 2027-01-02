// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import jaLocale from "@/locales/ja.json";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { buildLintDecorations } from "@/features/editor/LintDecorationPlugin";
import {
  autoRubyKey,
  createAutoRubyPlugin,
} from "@/features/editor/autoRuby/AutoRubyPlugin";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { CommentMark } from "@/features/editor/CommentMark";
import { EmphasisDotsMark } from "@/features/editor/EmphasisDotsMark";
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
            attrs: { base, annotation: "やまかわよし", baseAuthorship: null },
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
const replacementFailedTitle = jaLocale.kouetsu.typo.replacementFailed;
const partialRubyText =
  "ルビの付いた文字の一部だけが対象のため、自動で置き換えられません。";
let editor: Editor;
beforeEach(() => {
  editor = new Editor({
    extensions: [
      StarterKit,
      RubyNode,
      CommentMark,
      EmphasisDotsMark,
      AuthorshipMark,
    ],
    content: scene(),
  });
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
    expect(toast.error).toHaveBeenCalledWith(replacementFailedTitle, {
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

it("段落末の親文字全体を別の語にする置換は読みを移さず断り、本文を変えない", async () => {
  const original = scene();
  original.content[0].content.splice(2);
  editor.commands.setContent(original);
  const before = editor.getJSON();
  const [diag] = await scan((text) => [
    diagnostic({ start: 1, end: text.length }, "山川吉"),
  ]);
  expect(await fix(diag)).toBe(false);
  expect(editor.getJSON()).toEqual(before);
  expect(toast.error).toHaveBeenCalledWith(
    replacementFailedTitle,
    expect.anything(),
  );
  // 親文字の語を変える断りは、一部だけの文（問886）を出さない。
  expect(toast.error).not.toHaveBeenCalledWith(expect.anything(), {
    description: partialRubyText,
  });
});

it("段落末の親文字を含めて書き換えても読みを残して成功する", async () => {
  const original = scene();
  original.content[0].content.splice(2);
  editor.commands.setContent(original);
  const [diag] = await scan((text) => [
    diagnostic({ start: 0, end: text.length }, "手前山川𠮷"),
  ]);
  expect(await fix(diag)).toBe(true);
  const expected = scene();
  expected.content[0].content.splice(2);
  expected.content[0].content[0].text = "手前";
  expect(editor.getJSON()).toEqual(expected);
});

// 範囲に印があれば、ルビをまたぐ置換は断り、本文の文字も印も変えない。
const rubyMarks = [
  ["太字", { type: "bold" }],
  ["傍点", { type: "emphasisDots", attrs: { style: "dot" } }],
  ["コメント", { type: "comment", attrs: { id: "c1" } }],
  ["出典", { type: "authorship", attrs: { source: "ai" } }],
] as const;
it.each(rubyMarks)(
  "%s の印が範囲にあるルビをまたぐ置換は断り、本文と印を変えない",
  async (_, mark) => {
    const marked = scene();
    marked.content[0].content[0] = {
      type: "text",
      text: "前",
      marks: [mark],
    } as (typeof marked.content)[0]["content"][0];
    editor.commands.setContent(marked);
    const before = editor.getJSON();
    const [diag] = await scan((text) => [
      diagnostic({ start: 0, end: text.lastIndexOf("川") + 1 }, "手前山川𠮷正"),
    ]);
    expect(await fix(diag)).toBe(false);
    expect(editor.getJSON()).toEqual(before);
  },
);
it.each(rubyMarks)(
  "%s の印が範囲になければルビをまたぐ置換は置き換える",
  async (_, mark) => {
    // 印は範囲の外（後ろの段落）に置き、範囲の中には印を残さない。
    const marked = scene();
    marked.content[1].content[0] = {
      type: "text",
      text: "次段誤記",
      marks: [mark],
    } as (typeof marked.content)[1]["content"][0];
    editor.commands.setContent(marked);
    const [diag] = await scan((text) => [
      diagnostic({ start: 0, end: text.lastIndexOf("川") + 1 }, "手前山川𠮷正"),
    ]);
    expect(await fix(diag)).toBe(true);
    const expected = scene("正隣");
    expected.content[0].content[0].text = "手前";
    const after = editor.getJSON();
    expect(after.content?.[0]).toEqual(expected.content[0]);
    // 範囲の外の印は残す（属性の既定値は比べず、種類と文字で確かめる）。
    const next = after.content?.[1]?.content?.[0] as
      | { text?: string; marks?: { type: string }[] }
      | undefined;
    expect(next?.text).toBe("次段誤記");
    expect(next?.marks?.map((m) => m.type)).toEqual([mark.type]);
  },
);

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

it.each([0, 1])(
  "キャレット位置での Lint の修正（長さ %i）を自動ルビの打鍵に含めない",
  async (end) => {
    const [diag] = await scan(() => [diagnostic({ start: 0, end }, "霧島は")]);
    editor.commands.setTextSelection({ from: 1, to: 1 + end });
    editor.registerPlugin(
      createAutoRubyPlugin({
        getEntries: () => [],
        isComposing: () => false,
        shouldAsk: () => false,
        onAsk: vi.fn(),
      }),
    );
    expect(await fix(diag)).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toMatch(/^霧島は/);
    expect(autoRubyKey.getState(editor.state)?.typed).toBeNull();
  },
);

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
