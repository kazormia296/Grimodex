// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { RubyNode } from "@/features/editor/RubyNode";
import { useEditorStore } from "@/features/editor/editorStore";
import { buildOffsetMap } from "@/features/editor/offsetMap";
import { fixIssue } from "@/features/kouetsu/triage/issueActions";
import { fromLintDiagnostic } from "@/features/kouetsu/triage/issueModel";
import * as treeApi from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import * as bridge from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useLintConfigStore } from "./lintConfigStore";
import { useLintProjectStore } from "./lintProjectStore";
import { buildBlocksFromJson } from "./projectScan";
import type { Diagnostic, Utf16Range, WireLintBlock } from "./types";

vi.mock("./useLinter", () => ({ runLintNow: vi.fn() }));

// 親文字の中と直後に同じ「川」を置き、置換対象の文字列だけでは区別できなくする。
function scene(afterRuby = "川隣", afterBreak = "行末", next = "次段誤記") {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "前" },
          {
            type: "ruby",
            attrs: { base: "山川𠮷", annotation: "やまかわよし" },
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

let editor: Editor;
beforeEach(() => {
  editor = new Editor({ extensions: [StarterKit, RubyNode], content: scene() });
  useEditorStore.getState().setEditor(editor);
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
  const sceneId = "scene";
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  publishCurrentProjectId("project");
  useTreeStore.setState({ activeSceneId: sceneId });
  useLintConfigStore.setState({ isLoaded: true });
  vi.spyOn(treeApi, "listNodes").mockResolvedValue([
    { id: sceneId, nodeType: "scene", title: "場面" } as treeApi.TreeNodeLite,
  ]);
  vi.spyOn(treeApi, "loadSceneContents").mockResolvedValue(
    new Map([[sceneId, JSON.stringify(scene())]]),
  );
  // lint_text に実際に渡されたブロックから指摘の場面内位置を返す。
  vi.spyOn(bridge, "invoke").mockImplementation(async (_, args) => {
    const [first, next] = args?.blocks as WireLintBlock[];
    const range = locate(first.text, next);
    const diag: Diagnostic = {
      rule_id: "test/replace",
      message: "指摘",
      severity: "warning",
      range,
      fix: { range, label: "修正", replacement: "正" },
    };
    return { diagnostics: [diag], warnings: [], computed_at: 1 };
  });
  await useLintProjectStore.getState().start("project");
  const [result] = useLintProjectStore.getState().scenes;
  const issue = fromLintDiagnostic(sceneId, 0, result.diagnostics[0]);
  const applied = await fixIssue(issue);
  expect.soft(editor.getJSON()).toEqual(expected ?? scene());
  expect(applied).toBe(expected !== null);
});
