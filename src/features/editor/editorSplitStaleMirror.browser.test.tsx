/**
 * 実 Chromium で、分割表示の同じ場面の live mirror を版で守ることを確かめる。
 *
 * 製品の EditorPane を 2 枚 mount し、onUpdate → sceneContentStore → rAF の写し →
 * 実 useAutoSave → saveEditorDocument → 実 persistSceneBody を実物のまま通す。
 * 偽物は scene の読み込みと native の IPC（版の検査は grimodex-db の scene_body.rs と同じ条件）。
 * 「送り手の保存の確定」と「写しを当てる frame」の順は、frame を預かって固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import type { Editor as TiptapEditor } from "@tiptap/core";

const SCENE_ID = "scene-split";
const PROJECT_ID = "project-1";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: { content: "", version: 0 },
  saves: [] as { baseVersion: number | undefined; ok: boolean }[],
  requests: 0,
  hold: null as Promise<void> | null,
  /** 保存の確定（autosave の後続）と、右への写しの適用を起きた順に積む。 */
  log: [] as string[],
}));

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  const { useEffect } = await import("react");
  return {
    ...actual,
    useEditor: (config: Record<string, unknown>, deps?: unknown[]) => {
      const editor = actual.useEditor(config as never, deps as never);
      useEffect(() => {
        if (editor && !h.editors.includes(editor)) h.editors.push(editor);
      }, [editor]);
      return editor;
    },
  };
});

vi.mock("@/features/editor/document/loadEditorDocument", () => ({
  targetFromTab: (_contentType: string, id: string) => ({
    kind: "tree",
    id,
    nodeType: "scene",
    storage: "database",
  }),
  loadEditorDocument: vi.fn(async () => ({
    binding: {
      kind: "tree",
      id: SCENE_ID,
      nodeType: "scene",
      storage: "database",
      loadedVersion: h.row.version,
    },
    content: JSON.parse(h.row.content),
    unplacedBeatsDoc: "[]",
    projectId: PROJECT_ID,
  })),
}));

vi.mock("@/features/editor/document/sceneSidecars", () => ({
  loadSceneSidecars: vi.fn(async () => ({
    authorshipSpans: [],
    foreshadowAnchors: [],
  })),
  applySceneSidecars: vi.fn(),
}));

// 保存が版を確定した後に呼ばれるので、確定の時点の目印にする。
vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(() => h.log.push("committed")),
}));

vi.mock(
  "@/features/settings/hooks/useEditorSettings",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/settings/hooks/useEditorSettings")
      >();
    return {
      ...actual,
      useEditorSettings: () => ({
        ...actual.useEditorSettings(),
        autoSaveDelay: 300,
      }),
    };
  },
);

import { EditorPane } from "./EditorPane";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";
import { useProjectStore } from "../project/projectStore";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { _resetTimelapseBodyWriteTailsForTests } from "@/features/timelapse/bodyWriteMode";

const SCENE: TreeNodeData = {
  id: SCENE_ID,
  projectId: PROJECT_ID,
  parentId: null,
  nodeType: "scene",
  title: "Split Scene",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: "draft",
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  sourceUri: null,
  sourceMtime: null,
  archivedAt: null,
  createdAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
};

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const frames = async () => {
  for (let i = 0; i < 3; i++) await nextFrame();
};

const dbText = () =>
  (
    JSON.parse(h.row.content) as { content: { content: { text: string }[] }[] }
  ).content[0]!.content.map((node) => node.text).join("");

function installBridge() {
  let sequence = 0;
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (
      cmd: string,
      args?: { payload?: { contentJson: string; baseVersion?: number } },
    ) => {
      if (cmd === "db_execute") return { ok: true, value: { rows: [] } };
      if (cmd === "timelapse_append_batch") {
        sequence += 1;
        return { ok: true, value: { tailSequence: sequence } };
      }
      if (cmd === "save_scene_body_bundle") {
        const payload = args!.payload!;
        h.requests += 1;
        if (h.hold) await h.hold;
        const ok =
          payload.baseVersion == null || payload.baseVersion === h.row.version;
        h.saves.push({ baseVersion: payload.baseVersion, ok });
        if (!ok) {
          return {
            ok: false,
            error: `scene content conflict or scene not found in project: ${PROJECT_ID} / ${SCENE_ID}`,
          };
        }
        h.row = {
          content: payload.contentJson,
          version: h.row.version + 1,
        };
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: h.row.version,
            contentUpdatedAt: new Date().toISOString(),
            foreshadowRows: [],
            dbTransactionCount: 1,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

function holdSaves() {
  let release!: () => void;
  h.hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    h.hold = null;
    release();
  };
}

/** 写し（rAF でまとめて当てる）を、返した関数を呼ぶまで止める。 */
function holdFrames() {
  const real = window.requestAnimationFrame.bind(window);
  const held: FrameRequestCallback[] = [];
  const spy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback) => -held.push(callback));
  return () => {
    spy.mockRestore();
    for (const callback of held) real(callback);
  };
}

async function openSplit() {
  const view = render(
    <>
      {([0, 1] as const).map((group) => (
        <div key={group} data-testid={`pane-${group}`}>
          <EditorPane
            nodeId={SCENE_ID}
            contentType="scene"
            groupIndex={group}
            onFocus={() => {}}
          />
        </div>
      ))}
    </>,
  );
  const editorIn = (group: number) => {
    const pane = view.getByTestId(`pane-${group}`);
    const editor = (h.editors as TiptapEditor[]).find(
      (e) => !e.isDestroyed && pane.contains(e.view.dom),
    );
    if (!editor?.isEditable || editor.state.doc.textContent !== "start") {
      throw new Error(`pane ${group} is not loaded`);
    }
    return editor;
  };
  return waitFor(() => ({ left: editorIn(0), right: editorIn(1) }), {
    timeout: 10_000,
  });
}

async function type(editor: TiptapEditor, text: string) {
  editor.commands.focus("end");
  await nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
  await userEvent.keyboard(text);
  await frames();
}

const waitSaves = async (count: number) => {
  await waitFor(() => expect(h.saves).toHaveLength(count), { timeout: 8_000 });
  await frames();
};

beforeEach(() => {
  h.editors.length = 0;
  h.saves.length = 0;
  h.log.length = 0;
  h.requests = 0;
  h.hold = null;
  h.row = {
    content: JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "start" }] },
      ],
    }),
    version: 0,
  };
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/split.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useTreeStore.setState({
    nodes: [SCENE],
    scenes: [SCENE],
    activeSceneId: SCENE_ID,
    projectId: PROJECT_ID,
    nodePreviews: {},
    charCounts: {},
  });
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
});

afterEach(async () => {
  vi.restoreAllMocks();
  discardAllAutoSaves();
  cleanup();
  await nextFrame();
  discardAllAutoSaves();
  _resetDocumentSaveCoordinatorForTests();
  _resetTimelapseBodyWriteTailsForTests();
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe("分割表示の同じ場面の live mirror（実 Chromium）", () => {
  it("送り手の保存の確定が写しより先に来ても、応答待ちに打った分は写る", async () => {
    const { left, right } = await openSplit();
    const releaseSave = holdSaves();
    await type(left, "AA");
    await waitFor(() => expect(h.requests).toBe(1), { timeout: 8_000 });
    expect(right.state.doc.textContent).toBe("startAA");

    right.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) h.log.push("mirrored");
    });
    const releaseFrames = holdFrames();
    left.commands.insertContentAt(left.state.doc.content.size - 1, "BB");
    releaseSave();
    await waitFor(() => expect(h.log).toContain("committed"), {
      timeout: 8_000,
    });
    expect(right.state.doc.textContent).toBe("startAA");
    releaseFrames();
    await frames();

    expect(h.log.slice(0, 2)).toEqual(["committed", "mirrored"]);
    expect(right.state.doc.textContent).toBe("startAABB");

    await waitSaves(2);
    await type(right, "CC");
    expect(left.state.doc.textContent).toBe("startAABBCC");
    await waitSaves(3);
    expect(h.saves.map((save) => save.ok)).toEqual([true, true, true]);
    expect(dbText()).toBe("startAABBCC");
  }, 40_000);

  it("衝突の後に古い側が打っても、保存済みの文は画面からも DB からも消えない", async () => {
    const { left, right } = await openSplit();
    const releaseSave = holdSaves();
    await type(left, "AA");
    await waitFor(() => expect(h.requests).toBe(1), { timeout: 8_000 });
    await type(right, "BB");
    releaseSave();
    await waitSaves(2);
    expect(h.saves.map((save) => save.ok)).toEqual([true, false]);

    await type(right, "CC");
    expect(left.state.doc.textContent).toBe("startAA");

    await type(left, "DD");
    await waitFor(() => expect(dbText()).toBe("startAADD"), { timeout: 8_000 });
    await frames();
    await type(right, "EE");
    expect(left.state.doc.textContent).toBe("startAADD");

    await type(left, "FF");
    await waitFor(() => expect(dbText()).toBe("startAADDFF"), {
      timeout: 8_000,
    });
    expect(right.state.doc.textContent).toBe("startAABBCCEE");
  }, 40_000);
});
