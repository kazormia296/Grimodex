import { act, cleanup, render, waitFor } from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { Editor } from "@tiptap/core";
import initSqlJs, { type SqlValue } from "sql.js";
import wasm from "sql.js/dist/sql-wasm.wasm?url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { narrativeSceneScopeBindings, treeNodes } from "@/db/schema";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { loadSceneFull } from "@/features/tree/api";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "./EditorPane";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { discardAllRegisteredEditorDrafts } from "./editorSaveRegistry";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "./editorSessionStore";
import { rereadUnplacedBeatList } from "./beat/unplacedBeatLoad";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { useTabStore } from "./tabStore";

vi.mock("./inlineAi/inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAi/inlineAiApi")>()),
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));

// 読取り中に配置前のビートへ打った文が、読み終わりの後も残るかを見る。
// 読込み（tree_nodes の select）を保留して、その間に欄へ打つ。

const scene = makeNodeData({ id: "s", projectId: "p" });
const { id, projectId } = scene;
const ok = (value: unknown = null) => ({ ok: true, value });
const bodyDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const beats = (text: string) =>
  JSON.stringify([
    {
      id: "b",
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [{ type: "text", text }],
    },
  ]);
const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
  });

const SQL = await initSqlJs({ locateFile: () => wasm });
const db = new SQL.Database();
for (const table of [treeNodes, narrativeSceneScopeBindings]) {
  const columns = Object.values(getTableColumns(table)).map(
    ({ name }) => `"${name}"`,
  );
  db.run(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
}

let holdReads = false;
let held: { release: () => void } | null = null;

async function invoke(
  command: string,
  args: { sql?: string; method?: string; params?: SqlValue[] } = {},
) {
  if (command === "db_execute") {
    if (holdReads && /^\s*select/i.test(args.sql ?? "")) {
      await new Promise<void>((resolve) => {
        const before = held;
        held = {
          release: () => {
            before?.release();
            resolve();
          },
        };
      });
    }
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
  if (command === "save_scene_body_bundle") {
    return ok({
      contentVersion: 1,
      contentUpdatedAt: "",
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

function externalBeats(text: string) {
  db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
    beats(text),
  ]);
  act(() => {
    notifySameRendererDocumentWrite(treeDocumentKey(id), {
      domain: "tree",
      opType: "node.update",
      entityId: id,
    });
  });
}

async function mount() {
  const view = render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  const field = await waitFor(() => {
    const el = view.container.querySelector<HTMLElement & { editor: Editor }>(
      ".beat-inline-editor .ProseMirror",
    );
    if (!el?.editor.isEditable) throw new Error("欄の読込み中");
    return el.editor;
  });
  await act(async () => {
    field.commands.focus("end");
    await frame();
  });
  return { field, unmount: view.unmount };
}

beforeEach(() => {
  // 置き場の store と基点は窓の中で残るので、試験ごとに空へ戻す（基点が残ると、次の読込みが未保存と見なす）。
  useUnplacedBeatsStore.getState().resetForProject();
  db.run("DELETE FROM tree_nodes").run(
    "DELETE FROM narrative_scene_scope_bindings",
  );
  db.run(
    "INSERT INTO tree_nodes (id,project_id,node_type,version,content,unplaced_beats_doc) VALUES(?,?,'scene',0,?,?)",
    [id, projectId, bodyDoc("old body"), beats("seed")],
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
  holdReads = false;
  held?.release();
  held = null;
  act(() => {
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  useUnplacedBeatsStore.getState().resetForProject();
  await frame();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  Reflect.deleteProperty(window, "grimodex");
});

const storedText = () =>
  useUnplacedBeatsStore.getState().getBeats(id)[0]?.content[0]?.text ?? "";
const bandCount = () =>
  document.querySelectorAll('[data-testid="external-edit-conflict"]').length;
const clickBand = async (testId: string) => {
  const button = document.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  if (!button) throw new Error(`帯のボタンが無い: ${testId}`);
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
};
const releaseRead = async () => {
  const release = held?.release;
  held = null;
  holdReads = false;
  release?.();
  await settle();
};
const compose = (field: Editor, phase: "start" | "end") => {
  field.view.dom.dispatchEvent(
    new CompositionEvent(`composition${phase}`, { bubbles: true }),
  );
};

describe("読み直しの途中に打った未保存の字", () => {
  it("外の列が変わったら、読み直しの結果を置かず、字は残って帯が 1 本出る", async () => {
    const { field } = await mount();
    holdReads = true;
    const reread = rereadUnplacedBeatList(
      id,
      new AbortController().signal,
      () => loadSceneFull(id),
    );
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => userEvent.keyboard("追記"));
    db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
      beats("外のビート"),
    ]);
    await releaseRead();
    await reread;
    await settle();
    expect(storedText()).toBe("seed追記");
    expect(field.getText()).toContain("追記");
    expect(bandCount()).toBe(1);
  });

  it("変換中に読み直しが始まり外の列が変わっても、変換中の字は残り、帯で選ばせる", async () => {
    const { field } = await mount();
    compose(field, "start");
    await act(() => userEvent.keyboard("ab"));
    holdReads = true;
    const reread = rereadUnplacedBeatList(
      id,
      new AbortController().signal,
      () => loadSceneFull(id),
    );
    await waitFor(() => expect(held).not.toBeNull());
    db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
      beats("外のビート"),
    ]);
    compose(field, "end");
    await releaseRead();
    await reread;
    await settle();
    expect(storedText()).toContain("ab");
    expect(bandCount()).toBe(1);
  });

  it("外の列が変わっていなければ、読み直しで打った字を置き換えず、帯は出ない", async () => {
    const { field } = await mount();
    holdReads = true;
    const reread = rereadUnplacedBeatList(
      id,
      new AbortController().signal,
      () => loadSceneFull(id),
    );
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => userEvent.keyboard("追記"));
    await releaseRead();
    await reread;
    await settle();
    expect(storedText()).toBe("seed追記");
    expect(field.getText()).toContain("追記");
    expect(bandCount()).toBe(0);
  });

  it("帯で「今の文を残す」を選ぶと、打った字は残り、帯は外れる", async () => {
    const { field } = await mount();
    holdReads = true;
    const reread = rereadUnplacedBeatList(
      id,
      new AbortController().signal,
      () => loadSceneFull(id),
    );
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => userEvent.keyboard("追記"));
    db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
      beats("外のビート"),
    ]);
    await releaseRead();
    await reread;
    await settle();
    expect(bandCount()).toBe(1);
    await clickBand("external-edit-keep");
    expect(bandCount()).toBe(0);
    expect(storedText()).toBe("seed追記");
    expect(field.getText()).toContain("追記");
  });

  it("帯で「DB から再読み込み」を選ぶと、本文と置き場が外の内容になり、打った字は捨てる", async () => {
    const { field } = await mount();
    holdReads = true;
    const reread = rereadUnplacedBeatList(
      id,
      new AbortController().signal,
      () => loadSceneFull(id),
    );
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => userEvent.keyboard("追記"));
    db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
      beats("外のビート"),
    ]);
    await releaseRead();
    await reread;
    await settle();
    expect(bandCount()).toBe(1);
    await clickBand("external-edit-reload");
    await waitFor(() => expect(storedText()).toBe("外のビート"), {
      timeout: 4000,
    });
    expect(bandCount()).toBe(0);
    expect(field.getText()).toContain("外のビート");
    expect(field.getText()).not.toContain("追記");
  });

  it("読み始める前に打った未保存の字は、外の変更で帯が出て、字は残る", async () => {
    const { field } = await mount();
    await act(() => userEvent.keyboard("zz"));
    holdReads = true;
    externalBody("外の文");
    await settle();
    await releaseRead();
    expect(field.getText()).toContain("zz");
    expect(storedText()).toContain("zz");
    expect(bandCount()).toBe(1);
  });
});

describe("画面の読込みの途中に欄で打った字", () => {
  it("打った後に次の外の変更が届いて読込みをやり直しても、字は欄にあり、帯が 1 本出る", async () => {
    const { field } = await mount();
    holdReads = true;
    externalBeats("外のビート");
    await waitFor(() => expect(held).not.toBeNull());
    await act(() => userEvent.keyboard("追記"));
    externalBeats("外のビート 2");
    await settle();
    await releaseRead();
    await waitFor(() => expect(bandCount()).toBe(1));
    await settle();
    expect(field.getText()).toContain("seed追記");
    expect(storedText()).toBe("seed追記");
    const [row] = db.exec("SELECT unplaced_beats_doc FROM tree_nodes")[0]
      .values;
    expect(row[0]).toBe(beats("外のビート 2"));
  });
});
