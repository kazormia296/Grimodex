import { DndContext } from "@dnd-kit/core";
import type { Editor } from "@tiptap/core";
import { act, cleanup, render, waitFor, screen } from "@testing-library/react";
import i18next from "i18next";
import { getTableColumns, getTableName } from "drizzle-orm";
import initSqlJs, { type SqlValue } from "sql.js";
import wasm from "sql.js/dist/sql-wasm.wasm?url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { narrativeSceneScopeBindings, treeNodes } from "@/db/schema";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useProjectStore } from "@/features/project/projectStore";
import { loadSceneFull } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { BeatsHeader } from "./BeatsHeader";
import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { editUnplacedBeatFromGrid } from "./beat/editUnplacedBeatFromGrid";
import { rereadUnplacedBeatList } from "./beat/unplacedBeatLoad";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "./beat/unplacedBeatsStore";
import {
  discardAllRegisteredEditorDrafts,
  draftScope,
  retainedDraftFor,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { getInlineAiCommands } from "./inlineAi/inlineAiCommands";
import { isUnplacedBeatEditingLocked } from "./inlineAi/inlineAiPeerGuard";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { useLinearEditorStore } from "./linearEditorStore";
import { notifyEditorDocument } from "@/features/concurrency/externalWriteFeedRead";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { isEditorComposing } from "./pendingForeshadowRefresh";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import { useTabStore } from "./tabStore";
import { isUnplacedBeatInputPending as pending } from "./useEditorPaneSceneVersionHandoff";

vi.mock("./inlineAi/inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAi/inlineAiApi")>()),
  generateInlineAi: vi.fn(async () => ({ model: "test", text: "" })),
}));

const scene = makeNodeData({ id: "s", projectId: "p" });
const { id, projectId } = scene;
const beat = (text: string): UnplacedBeat => ({
  id: "b",
  beatType: "free",
  pov: null,
  collapsed: false,
  // 打鍵位置は印の外。確定時の AiEditedPlugin による印の補正とは別に 30 ms の反映を見る。
  content: [
    {
      type: "text",
      text: text.slice(0, -1),
      marks: [
        {
          type: "authorship",
          attrs: {
            source: "ai",
            model: "test",
            manualOverride: false,
            timestamp: null,
            traceId: null,
            chatMessageId: null,
            toolName: null,
            toolVersion: null,
            originalLength: null,
          },
        },
      ],
    },
    { type: "text", text: text.slice(-1) },
  ],
});
const store = useUnplacedBeatsStore.getState;
const stored = () => store().getBeats(id)[0];
const shown = (field: Editor) => field.state.doc.firstChild!.content.toJSON();
const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
const SQL = await initSqlJs({ locateFile: () => wasm });
const db = new SQL.Database();
for (const table of [treeNodes, narrativeSceneScopeBindings]) {
  const columns = Object.values(getTableColumns(table)).map(
    ({ name }) => `"${name}"`,
  );
  db.run(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
}
const saved = async () =>
  JSON.parse((await loadSceneFull(id)).unplacedBeatsDoc) as UnplacedBeat[];
const writes: string[] = [];
let owners = 0;
let unsubscribe: () => void;

// IO 境界だけを置き換える。Grid と本文の書込みは同じ行の版を照合する。
const ok = (value: unknown = null) => ({ ok: true, value });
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
  if (
    p &&
    (command === "save_scene_body_bundle" || p.patch?.unplacedBeatsDoc)
  ) {
    const doc = p.patch?.unplacedBeatsDoc ?? p.unplacedBeatsDoc;
    writes.push(doc);
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1 WHERE version=?",
      [doc, p.baseVersion],
    );
    if (!db.getRowsModified()) throw new Error("conflict");
    const version = p.baseVersion + 1;
    return ok(
      p.patch
        ? { id, projectId, version, updatedAt: p.updatedAt }
        : {
            contentVersion: version,
            contentUpdatedAt: p.updatedAt,
            foreshadowRows: [],
            dbTransactionCount: 1,
            placedBeatPreview: null,
            unplacedBeatPreview: null,
          },
    );
  }
  if (command === "foreshadow_list_with_labels")
    return ok({ foreshadows: [], setups: [] });
  if (command === "list_annotations_for_scene") return ok({ annotations: [] });
  if (command === "narrative_extraction_capture_workspace_binding")
    return ok({ authorityInstanceId: "test" });
  return ok([]);
}

beforeEach(() => {
  db.run("DELETE FROM tree_nodes").run(
    "DELETE FROM narrative_scene_scope_bindings",
  );
  db.run(
    "INSERT INTO tree_nodes (id,project_id,node_type,version,content,unplaced_beats_doc) VALUES(?,?,'scene',0,'{}',?)",
    [id, projectId, JSON.stringify([beat("seed")])],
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
  vi.mocked(generateInlineAi).mockClear();
  writes.length = owners = 0;
  unsubscribe = useInlineAiStore.subscribe((current, previous) => {
    if (previous.status === "idle" && current.status !== "idle") owners++;
  });
});
afterEach(async () => {
  unsubscribe();
  act(() => {
    useProseStagingStore.getState().clear();
    useInlineAiStore.getState().reset();
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  await frame();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  store().resetForProject();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  Reflect.deleteProperty(window, "grimodex");
});

function LinearHeader() {
  const editor = useLinearEditorStore((s) => s.editorsById[id]);
  return (
    <DndContext>
      <BeatsHeader sceneId={id} editor={editor} setMentionPopup={() => {}} />
    </DndContext>
  );
}
async function mount(linear: boolean) {
  const view = render(
    linear ? (
      <>
        <LinearSceneBlock
          sceneId={id}
          isMounted
          isActive
          placeholderHeight={300}
          onHeightChange={() => {}}
          onFocus={() => {}}
        />
        <LinearHeader />
      </>
    ) : (
      <EditorPane
        nodeId={id}
        contentType="scene"
        groupIndex={0}
        onFocus={() => {}}
      />
    ),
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
  expect(document.activeElement).toBe(field.view.dom);
  const body = view.container.querySelector<HTMLElement & { editor: Editor }>(
    '[data-editor-loaded-document-id="s"] .ProseMirror',
  )!.editor;
  expect(body).not.toBe(field);
  return { field, body, unmount: view.unmount };
}
const typeX = () => act(() => userEvent.keyboard("X"));
const leaseForReadOnly = () => {
  let lease!: ReturnType<typeof acquireQuiescenceLease>;
  act(() => {
    lease = acquireQuiescenceLease("workspace-open");
  });
  return lease;
};
const compose = (field: Editor, phase: "start" | "update" | "end") => {
  field.view.dom.dispatchEvent(
    new CompositionEvent(`composition${phase}`, { bubbles: true }),
  );
};
const reread = () =>
  rereadUnplacedBeatList(id, new AbortController().signal, () =>
    loadSceneFull(id),
  );
async function external() {
  const unplacedBeatsDoc = JSON.stringify([beat("external")]);
  db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=1", [
    unplacedBeatsDoc,
  ]);
  await reread();
  handOffSceneVersion(id, { from: 0, to: 1, unplacedBeatsDoc });
}
const bands = () =>
  document.querySelectorAll('[data-testid="external-edit-conflict"]').length;
function noStart() {
  expect(owners).toBe(0);
  expect(generateInlineAi).not.toHaveBeenCalled();
  expect(isUnplacedBeatEditingLocked(id)).toBe(false);
}

describe.each([false, true])("未配置欄の読み直し (Linear=%s)", (linear) => {
  it("打っていない欄の表示と版の読み直し、続きの保存と離脱後の再読を照合する", async () => {
    const { field, unmount } = await mount(linear);
    await act(external);
    expect(stored()).toEqual(beat("external"));
    expect(shown(field)).toEqual(stored().content);
    expect(pending(id)).toBe(false);
    expect(writes).toHaveLength(0);
    noStart();
    await typeX();
    expect(field.getText()).toBe("externalX");
    await act(() => flushAllAutoSaves());
    expect(writes).toHaveLength(1);
    const expected = [stored()];
    expect(await saved()).toEqual(expected);
    unmount();
    store().clearScene(id);
    const reopened = await mount(linear);
    expect(shown(reopened.field)).toEqual(expected[0].content);
  });

  it("受理後の置き場の変化と打鍵を、外部版の読み直しと照合する", async () => {
    const { field, unmount } = await mount(linear);
    await typeX();
    expect(field.getText()).toBe("seedX");
    const typed = shown(field);
    await act(external);
    await settle();
    // 未保存の字は欄にも置き場にも残り、外の版は DB に残る。どちらを使うかは帯で選ぶ。
    expect(shown(field)).toEqual(typed);
    expect(stored().content).toEqual(typed);
    expect(pending(id)).toBe(false);
    expect(bands()).toBe(1);
    expect(await saved()).toEqual([beat("external")]);
    expect(writes).toHaveLength(0);
    noStart();
    unmount();
    await settle();
    expect(await saved()).toEqual([beat("external")]);
    expect(pending(id)).toBe(false);
  });

  it("保存した後に外の版を読み直した欄は追いつき、Undo も続きの打鍵も外の版を置き換えない", async () => {
    const { field } = await mount(linear);
    await typeX();
    await waitFor(() => expect(writes).toHaveLength(1), { timeout: 5000 });
    db.run("UPDATE tree_nodes SET unplaced_beats_doc=?, version=version+1", [
      JSON.stringify([beat("external")]),
    ]);
    await act(async () => {
      notifyEditorDocument(
        treeDocumentKey(id),
        {
          sequence: 1,
          domain: "tree",
          opType: "node.update",
          entityType: "tree_node",
          entityId: id,
          projectId,
          payload: "{}",
        } as never,
        false,
      );
    });
    await waitFor(
      () => expect(shown(field)).toEqual(beat("external").content),
      { timeout: 3000 },
    );
    expect(bands()).toBe(0);

    await act(() => userEvent.keyboard("{Control>}z{/Control}"));
    expect(field.getText()).toBe("external");
    await typeX();
    expect(field.getText()).toBe("externalX");
    await waitFor(() => expect(writes).toHaveLength(2), { timeout: 5000 });
    expect(await saved()).toEqual([stored()]);
    expect(
      stored()
        .content.map((node) => node.text)
        .join(""),
    ).toBe("externalX");
  });

  it("変換の開始から確定まで、Grid 編集と読み直しを照合する（離脱時の保存先は従来と同じ）", async () => {
    const { field, unmount } = await mount(linear);
    compose(field, "start");
    await typeX();
    expect(field.getText()).toBe("seedX");
    expect(field.view.composing).toBe(true);
    const typed = stored();
    await act(async () => {
      await editUnplacedBeatFromGrid(id, typed.id, "grid", typed);
      await reread();
    });
    expect(shown(field)).toEqual(typed.content);
    expect(field.view.composing).toBe(true);
    expect(pending(id)).toBe(true);
    const start = performance.now();
    const changes: number[] = [];
    const stop = store().subscribe(id, () =>
      changes.push(performance.now() - start),
    );
    compose(field, "end");
    expect(pending(id)).toBe(true);
    expect(stored().content[0].text).toBe("grid");
    noStart();
    await settle();
    stop();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toBeGreaterThanOrEqual(29);
    expect(shown(field)).toEqual(typed.content);
    expect(stored()).toEqual(typed);
    expect(pending(id)).toBe(false);
    expect(writes).toHaveLength(1);
    const [grid] = await saved();
    expect(grid.content[0].text).toBe("grid");
    // 本文なしの版の引継ぎは、Linear と中央で条件が違う（中央は未反映の欄があると引き継がない）。離脱時の保存先は従来と同じ。
    unmount();
    await waitFor(() => expect(writes).toHaveLength(2));
    await reread();
    expect(await saved()).toEqual([linear ? typed : grid]);
    // 中央では保存が拒まれた字が残る。読み直しは、その字を置き場から外さない。
    expect(stored()).toEqual(typed);
  });

  it("打たない変換の解除条件と、終了後の版の読み直しを照合する", async () => {
    const { field } = await mount(linear);
    compose(field, "start");
    await act(external);
    field.view.dom.blur();
    await settle();
    expect(field.view.composing).toBe(true);
    expect(isEditorComposing(field)).toBe(true);
    expect(shown(field)).toEqual(beat("seed").content);
    compose(field, "end");
    await settle();
    expect(shown(field)).toEqual(beat("external").content);
    expect(writes).toHaveLength(0);
    noStart();
  });

  it("確定直後の Grid 編集と、未反映の変換結果を照合する", async () => {
    const { field } = await mount(linear);
    compose(field, "start");
    await typeX();
    const typed = stored();
    act(() => {
      compose(field, "end");
      store().updateBeat(id, typed.id, {
        content: [{ type: "text", text: "grid" }],
      });
    });
    expect(shown(field)).toEqual(typed.content);
    expect(stored().content[0].text).toBe("grid");
    noStart();
    await settle();
    expect(stored()).toEqual(typed);
  });

  it("静止中の DOM 終了を欄自身で記録し、解除・blur 後も真の生値と区別する", async () => {
    const { field } = await mount(linear);
    compose(field, "start");
    expect(field.view.composing).toBe(true);
    const lease = leaseForReadOnly();
    try {
      expect(field.isEditable).toBe(false);
      compose(field, "end");
      await settle();
      expect(isEditorComposing(field)).toBe(true);
      expect(pending(id)).toBe(true);
      noStart();
    } finally {
      await act(async () => lease.release());
    }
    field.view.dom.blur();
    await frame();
    expect(field.view.composing).toBe(true);
    expect(isEditorComposing(field)).toBe(false);
    expect(pending(id)).toBe(false);
    expect(shown(field)).toEqual(stored().content);
    expect(writes).toHaveLength(0);
    compose(field, "update");
    await settle();
    expect(isEditorComposing(field)).toBe(true);
    expect(pending(id)).toBe(true);
  });

  it("静止中の終了後の表示と、外部版の読み直しを照合する", async () => {
    const { field } = await mount(linear);
    compose(field, "start");
    await act(external);
    expect(shown(field)).toEqual(beat("seed").content);
    const lease = leaseForReadOnly();
    try {
      compose(field, "end");
      await settle();
      expect(pending(id)).toBe(true);
    } finally {
      await act(async () => lease.release());
    }
    await waitFor(() => expect(shown(field)).toEqual(beat("external").content));
    expect(pending(id)).toBe(false);
    expect(writes).toHaveLength(0);
    noStart();
  });

  it("一致・保存後は同じ場面で生成でき、欄と DB の文と印を変えない", async () => {
    const { field, body } = await mount(linear);
    await act(external);
    await typeX();
    await act(() => flushAllAutoSaves());
    const expected = stored();
    expect(pending(id)).toBe(false);
    noStart();
    const command = getInlineAiCommands().find((cmd) => cmd.id === "continue");
    await act(async () => {
      body.view.dom.dispatchEvent(
        new CustomEvent("inlineai:slash-command", { detail: { command } }),
      );
    });
    await waitFor(() =>
      expect(useInlineAiStore.getState().status).toBe("diffShown"),
    );
    expect(owners).toBe(1);
    expect(generateInlineAi).toHaveBeenCalledTimes(1);
    expect(shown(field)).toEqual(expected.content);
    expect(await saved()).toEqual([expected]);
  });

  it("準備前と所有直前の二度の照会の間の変換の開始を、場面と離脱の別に照合する", async () => {
    const { field, unmount } = await mount(linear);
    expect(pending(id)).toBe(false);
    compose(field, "start");
    expect(pending(id)).toBe(true);
    expect(pending("other")).toBe(false);
    noStart();
    compose(field, "end");
    compose(field, "start");
    await settle();
    expect(pending(id)).toBe(true);
    unmount();
    expect(pending(id)).toBe(false);
  });
});

it("中央で下書きに戻すと、開いている欄も置き場も戻した字になる", async () => {
  const { field, unmount } = await mount(false);
  compose(field, "start");
  await typeX();
  const typed = stored();
  await act(() => editUnplacedBeatFromGrid(id, typed.id, "grid", typed));
  compose(field, "end");
  await settle();
  unmount();
  await waitFor(() =>
    expect(
      retainedDraftFor(treeDocumentKey(id), draftScope(projectId)),
    ).toBeDefined(),
  );

  render(
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  const restore = await screen.findByRole("button", {
    name: i18next.t("sceneLoad.restoreDraft"),
  });
  await act(async () => restore.click());

  await waitFor(() =>
    expect(
      document.querySelector(".beat-inline-editor .ProseMirror")?.textContent,
    ).toBe("seedX"),
  );
  expect(stored().content).toEqual(typed.content);
});

it("中央の版の読み直し後に、同じ場面の提案の表示を照合する", async () => {
  const { field } = await mount(false);
  await act(external);
  expect(pending(id)).toBe(false);
  noStart();
  await act(async () => {
    useProseStagingStore.getState().enqueue({
      sceneId: id,
      mode: "insert",
      stagingId: "test",
      text: "proposal",
    });
  });
  expect(useInlineAiStore.getState().status).toBe("diffShown");
  expect(isUnplacedBeatEditingLocked(id)).toBe(true);
  expect(owners).toBe(1);
  expect(shown(field)).toEqual(beat("external").content);
  expect(await saved()).toEqual([stored()]);
  expect(writes).toHaveLength(0);
});
