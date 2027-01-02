import { act, cleanup, render, waitFor } from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import initSqlJs, { type SqlValue } from "sql.js";
import wasm from "sql.js/dist/sql-wasm.wasm?url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { narrativeSceneScopeBindings, treeNodes } from "@/db/schema";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { discardAllRegisteredEditorDrafts } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { EditorPane } from "./EditorPane";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { useTabStore } from "./tabStore";
import type { Editor } from "@tiptap/core";

// 前の版で実 Chromium でしか見えなかった不具合（あらすじの打鍵が再読で止まる）を、
// 今の枝で焦点・変換中の文字・連打の 3 点から確かめる。
vi.mock("./inlineAi/inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAi/inlineAiApi")>()),
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));

const scene = makeNodeData({ id: "s", projectId: "p" });
const { id, projectId } = scene;
const ok = (value: unknown = null) => ({ ok: true, value });
const SQL = await initSqlJs({ locateFile: () => wasm });
const db = new SQL.Database();
for (const table of [treeNodes, narrativeSceneScopeBindings]) {
  const columns = Object.values(getTableColumns(table)).map(
    ({ name }) => `"${name}"`,
  );
  db.run(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
}
const bodyDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

// IO 境界だけを置き換える。本文の保存は同じ行の版を照合する。
async function invoke(
  command: string,
  args: {
    sql?: string;
    method?: string;
    params?: SqlValue[];
    payload?: {
      patch?: { unplacedBeatsDoc: string };
      baseVersion: number;
      unplacedBeatsDoc: string;
      updatedAt: string;
    };
  } = {},
) {
  if (command === "db_execute") {
    try {
      const [result] = db.exec(args.sql!, args.params ?? []);
      const rows = result?.values ?? [];
      return ok({
        rows: ["all", "get", "values"].includes(args.method!)
          ? rows
          : rows.map((row) =>
              Object.fromEntries(result.columns.map((key, i) => [key, row[i]])),
            ),
      });
    } catch (error) {
      if (!String(error).includes("no such table")) throw error;
      return ok({ rows: [] });
    }
  }
  const p = args.payload;
  if (p && command === "save_scene_body_bundle") {
    const doc = p.unplacedBeatsDoc;
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1 WHERE version=?",
      [doc, p.baseVersion],
    );
    if (!db.getRowsModified()) throw new Error("conflict");
    const version = p.baseVersion + 1;
    return ok({
      contentVersion: version,
      contentUpdatedAt: p.updatedAt,
      foreshadowRows: [],
      dbTransactionCount: 1,
      placedBeatPreview: null,
      unplacedBeatPreview: null,
    });
  }
  if (command === "foreshadow_list_with_labels")
    return ok({ foreshadows: [], setups: [] });
  if (command === "list_annotations_for_scene") return ok({ annotations: [] });
  if (command === "narrative_extraction_capture_workspace_binding")
    return ok({ authorityInstanceId: "test" });
  return ok([]);
}

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
const synopsisEl = () =>
  document.querySelector<HTMLTextAreaElement>(
    '[data-testid="synopsis-field"] textarea',
  );
const bodyEditor = () =>
  document.querySelector<HTMLElement & { editor: Editor }>(
    '[data-editor-loaded-document-id="s"] .ProseMirror',
  )?.editor;

// 外の書込みを DB に入れ、同じ画面の通知で再読を起こす（前の版の試験と同じ経路）。
function externalBody(text: string) {
  db.run("UPDATE tree_nodes SET content=?, version=version+1", [bodyDoc(text)]);
  act(() => {
    notifySameRendererDocumentWrite(treeDocumentKey(id), {
      domain: "editor",
      opType: "doc.step",
      entityId: id,
    });
  });
}

// 変換の途中は、ブラウザの入力と同じく入力イベントを組で送る。
function setComposing(el: HTMLTextAreaElement, value: string, data: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  setter.call(el, value);
  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "insertCompositionText",
      data,
      isComposing: true,
    }),
  );
}

async function mountSynopsis() {
  const view = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  const el = await waitFor(() => {
    const field = synopsisEl();
    if (!field) throw new Error("あらすじの欄の表示待ち");
    const body = bodyEditor();
    if (!body?.isEditable) throw new Error("本文の読込み待ち");
    return field;
  });
  await act(async () => {
    el.focus();
    await frame();
  });
  return { el, unmount: view.unmount };
}

beforeEach(() => {
  db.run("DELETE FROM tree_nodes").run(
    "DELETE FROM narrative_scene_scope_bindings",
  );
  db.run(
    "INSERT INTO tree_nodes (id,project_id,node_type,version,content,unplaced_beats_doc) VALUES(?,?,'scene',0,?,'[]')",
    [id, projectId, bodyDoc("old body")],
  );
  db.run(
    "INSERT INTO narrative_scene_scope_bindings (project_id,scene_id,scene_incarnation_id) VALUES(?,?,'test')",
    [projectId, id],
  );
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      invoke,
      listen: () => () => {},
      emit: async () => {},
    },
  });
  publishCurrentProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useTreeStore.setState({
    nodes: [scene],
    scenes: [scene],
    projectId,
    activeSceneId: id,
  });
  useTabStore.getState().ensureTab(id);
});

afterEach(async () => {
  act(() => {
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  await frame();
  useEditorSessionStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  Reflect.deleteProperty(window, "grimodex");
});

describe("あらすじを打っている途中の再読", () => {
  it("焦点：打っている途中に本文が再読されても、焦点はあらすじに残り、後の文字も入る", async () => {
    const { el } = await mountSynopsis();
    await act(() => userEvent.keyboard("abc"));
    externalBody("外の文");
    await act(() => userEvent.keyboard("def"));
    await settle();
    expect(bodyEditor()?.getText()).toBe("外の文");
    expect(synopsisEl()).toBe(el);
    expect(document.activeElement).toBe(el);
    expect(el.value).toBe("abcdef");
  });

  it("変換中：変換の途中に再読が入り、確定した文字も入る", async () => {
    const { el } = await mountSynopsis();
    await act(() => userEvent.keyboard("ab"));
    el.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    setComposing(el, "ab か", "か");
    externalBody("外の文");
    await settle();
    setComposing(el, "ab かな", "かな");
    el.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, data: "かな" }),
    );
    await act(() => userEvent.keyboard("x"));
    await settle();
    expect(bodyEditor()?.getText()).toBe("外の文");
    expect(document.activeElement).toBe(el);
    expect(el.value).toBe("ab かなx");
  });

  it("連打：再読の直後に連続して打っても、すべての文字が入る", async () => {
    const { el } = await mountSynopsis();
    externalBody("外の文");
    const typed = "0123456789".repeat(4);
    await act(() => userEvent.keyboard(typed));
    await settle();
    expect(bodyEditor()?.getText()).toBe("外の文");
    expect(document.activeElement).toBe(el);
    expect(el.value).toBe(typed);
  });
});
