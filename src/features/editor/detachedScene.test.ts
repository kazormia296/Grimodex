// @vitest-environment happy-dom
import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import { afterEach, expect, it } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { getFileBackedEditorExtensions } from "@/features/external-mount/fileBackedEditorExtensions";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { generateExport } from "@/features/export/exportEngine";
import { serializeSceneContent } from "@/features/export/zipExport/sceneSerializer";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "@/features/export/zipExport/types";
import { generateNovelExport } from "@/features/export/novelExport";
import { DEFAULT_EXPORT_SETTINGS } from "@/features/export/types";
import { createRevision, getRevision } from "@/features/revision/api";
import {
  createNode,
  loadSceneContent,
  saveSceneContent,
} from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { prosemirrorToText } from "@/lib/prosemirror";
import {
  countSceneBodyChars,
  countSceneBodyCharsFromJson,
} from "./charCountForBody";
import { getEditorExtensions, getReadonlyEditorExtensions } from "./extensions";
import { parseMarkdownToSlice } from "./markdownPaste";

const markdown = "- [ ] 原稿\n- [x] 校正\n\n挿絵![図](page.png)";
const projectId = "default-project";
const editors: Editor[] = [];
function open(content: JSONContent, readonly = false) {
  const editor = new Editor({
    extensions: readonly
      ? getReadonlyEditorExtensions()
      : getEditorExtensions(),
    editable: !readonly,
    enableContentCheck: true,
    content,
  });
  editors.push(editor);
  editor.state.doc.check();
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  publishCurrentProjectId(null);
});

it("外部場面の node と mark はすべて普通の場面でも読める", () => {
  const file = getSchema(getFileBackedEditorExtensions());
  const scene = getSchema(getEditorExtensions());
  for (const kind of ["nodes", "marks"] as const) {
    expect(
      Object.keys(file[kind]).filter((name) => !scene[kind][name]),
    ).toEqual([]);
  }
});

it("打鍵と貼り付けではチェック項目と画像を作らない", () => {
  const editor = open({ type: "doc", content: [{ type: "paragraph" }] });
  for (const ch of "[ ] ![図](page.png)") {
    const { view } = editor;
    const { from, to } = view.state.selection;
    if (
      !view.someProp("handleTextInput", (handle) =>
        handle(view, from, to, ch, () =>
          view.state.tr.insertText(ch, from, to),
        ),
      )
    )
      view.dispatch(view.state.tr.insertText(ch, from, to));
  }
  expect(editor.getText()).toBe("[ ] ![図](page.png)");
  const slice = parseMarkdownToSlice(editor, markdown);
  expect(slice).not.toBeNull();
  expect(JSON.stringify(slice)).not.toMatch(/"(?:taskList|taskItem|image)"/);
  expect(JSON.stringify(slice)).toContain("[ ] 原稿");
  expect(editor.commands).not.toHaveProperty("toggleTaskList");
  expect(editor.commands).not.toHaveProperty("setImage");
});

it("普通の場面でチェック・取り消し・保存・再読込・版の閲覧と本文利用ができる", async () => {
  publishCurrentProjectId(projectId);
  const doc = markdownToPmJson(markdown);
  const editor = open(doc);
  const check = editor.view.dom.querySelector<HTMLInputElement>(
    "input[type=checkbox]",
  )!;
  expect(check.checked).toBe(false);
  expect(editor.view.dom.querySelector("img")?.getAttribute("src")).toBe(
    "page.png",
  );
  check.checked = true;
  check.dispatchEvent(new Event("change", { bubbles: true }));
  expect(editor.state.doc.child(0).child(0).attrs.checked).toBe(true);
  expect(editor.commands.undo()).toBe(true);
  expect(editor.state.doc.child(0).child(0).attrs.checked).toBe(false);
  editor.commands.insertContentAt(3, "新");
  const content = JSON.stringify(editor.getJSON());
  const id = crypto.randomUUID();
  await createNode({
    id,
    projectId,
    nodeType: "scene",
    title: "場面",
    sortOrder: "a0",
  });
  await saveSceneContent(id, { projectId, content });
  const saved = await loadSceneContent(id);
  expect(open(JSON.parse(saved)).getJSON()).toEqual(editor.getJSON());
  const revision = await createRevision({
    scope: captureWorkspaceWriteScope(projectId),
    entityType: "scene",
    entityId: id,
    content: saved,
    snapshotType: "manual",
  });
  const version = await getRevision(revision!.id);
  expect(open(JSON.parse(version!.content), true).getJSON()).toEqual(
    editor.getJSON(),
  );
  expect(countSceneBodyChars(editor.state.doc)).toBe(7);
  expect(countSceneBodyCharsFromJson(saved)).toBe(7);
  expect(prosemirrorToText(saved)).toMatch(/新原稿[\s\S]*校正[\s\S]*挿絵/);
  editor.commands.setFindQuery("新原稿");
  expect(editor.storage.findReplace.matches).toHaveLength(1);
  await useTreeStore.getState().reloadTreeOrThrow(projectId);
  for (const format of ["markdown", "plaintext", "html"] as const) {
    const output = generateExport({
      nodes: useTreeStore.getState().nodes,
      contentMap: { [id]: saved },
      checkedIds: new Set([id]),
      settings: { ...DEFAULT_EXPORT_SETTINGS, format },
    });
    expect(output).toMatch(/新原稿[\s\S]*校正[\s\S]*挿絵/);
    if (format === "markdown") {
      expect(output).toContain("![図](page.png)");
      expect(output).toContain("- [x] 校正");
    }
  }
  const archive = serializeSceneContent(saved, DEFAULT_ZIP_EXPORT_SETTINGS);
  expect(archive.markdown).toContain("- [x] 校正");
  expect(archive.markdown).toContain("![図](page.png)");
  const novel = generateNovelExport({
    title: "本",
    outline: "",
    aiInstructions: "",
    sceneDocs: [saved],
    codexEntries: [],
  });
  expect(novel).toContain("新原稿<br>・校正<br>挿絵");
});
