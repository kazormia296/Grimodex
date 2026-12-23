/**
 * 連続表示（LinearSceneBlock）で inline AI を始める前に打った本文は、押下時の保存（prepare）で
 * 保存に含まれる。AI の生成中・差分表示の間に行が描画から外れても、その本文は保存に含まれ、
 * 生成文は保存に含まれないことを、実 Chromium で確かめる。
 * - 直接の unmount。
 * - 窓を 720px 未満へ狭め、連続表示（LinearEditorView）を外す。
 * - 実スクロール。この harness では底へ動かしても全行が描画されたままで、行の外れは確かめない。
 *
 * 自動保存の間隔は製品の既定（2000ms）のまま。生成文の不在は、既定の間隔より長く待って確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { Editor as TiptapEditor } from "@tiptap/core";

const SCENE_ID = "scene-inline-unmount";
const PROJECT_ID = "project-1";
/** 既定の自動保存の間隔（2000ms）より長い待ち。この後に生成文が保存に入っていなければ、入らない。 */
const AFTER_AUTOSAVE_WAIT_MS = 2600;

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  /** save_scene_body_bundle の引数（payload 全体）を JSON にしたもの。 */
  saves: [] as string[],
  version: 0,
  /** generateInlineAi（生成の応答）の呼び出し回数。 */
  genCalls: 0,
  /** null でなければ、この Promise が解決するまで生成の応答を返さない。 */
  genGate: null as Promise<void> | null,
  genRelease: null as null | (() => void),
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

vi.mock("@/features/tree/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/tree/api")>();
  return {
    ...actual,
    saveSceneContentInner: vi.fn(async () => {
      h.version += 1;
      return {
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: h.version,
        contentUpdatedAt: new Date().toISOString(),
      };
    }),
    loadSceneFull: vi.fn(async () => ({
      content: JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "start" }] },
        ],
      }),
      unplacedBeatsDoc: "[]",
      projectId: PROJECT_ID,
      version: 0,
    })),
  };
});

// 生成の応答（ネットワーク）だけを fake にする。chunk は製品の generate が受け取り、本文へ挿入する。
vi.mock("@/features/editor/inlineAi/inlineAiApi", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/editor/inlineAi/inlineAiApi")
    >();
  return {
    ...actual,
    generateInlineAi: vi.fn(
      async (
        _command: unknown,
        _context: unknown,
        onChunk: (chunk: string) => void,
      ) => {
        h.genCalls += 1;
        onChunk("AI の生成文");
        if (h.genGate) await h.genGate;
        return {
          text: "AI の生成文",
          model: "test-model",
          stopReason: "end_turn",
          promptText: "",
        };
      },
    ),
  };
});

vi.mock("@/features/attribution/api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/attribution/api")>();
  return {
    ...actual,
    loadAuthorshipSpans: vi.fn(async () => []),
    saveAuthorshipSpans: vi.fn(async () => {}),
  };
});
vi.mock("@/features/foreshadow/saveAnchors", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/foreshadow/saveAnchors")>();
  return {
    ...actual,
    saveForeshadowAnchors: vi.fn(async () => []),
    loadForeshadowAnchors: vi.fn(async () => []),
  };
});
vi.mock("@/features/post-effect/syncAnnotations", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/post-effect/syncAnnotations")
    >();
  return { ...actual, saveAnnotationAnchors: vi.fn(async () => {}) };
});
vi.mock("@/features/editor/beat/mentionApi", () => ({
  upsertSceneBeatMentions: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/beat/beatPovCacheApi", () => ({
  upsertSceneBeatPovOverrides: vi.fn(async () => {}),
}));

import { LinearSceneBlock } from "./LinearSceneBlock";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";
import { useProjectStore } from "../project/projectStore";
import { useWorkspaceStore } from "../workspace/store";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { SceneEditor } from "../tree/SceneEditor";
import { useTabStore } from "./tabStore";
import { useViewportProfile } from "@/runtime/useViewportProfile";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";

const SCENE: TreeNodeData = {
  id: SCENE_ID,
  projectId: PROJECT_ID,
  parentId: null,
  nodeType: "scene",
  title: "Inline AI Scene",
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

/** 実スクロールの試験で、連続表示を縦に長くするための追加の場面。 */
const EXTRA_SCENES: TreeNodeData[] = Array.from({ length: 10 }, (_, index) => ({
  ...SCENE,
  id: `scene-inline-extra-${index + 1}`,
  title: `Extra ${index + 1}`,
}));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

function latestEditor(): TiptapEditor {
  const e = h.editors.at(-1);
  if (!e) throw new Error("no editor was created");
  return e as TiptapEditor;
}

const savedRaw = () => h.saves.join("\n");
/** 開始前の本文が 1 回の保存に 1 度だけ入っていることを確かめる。 */
const expectTypedTextSavedOnce = () => {
  expect(h.saves).toHaveLength(1);
  expect(savedRaw().split("UNSAVED")).toHaveLength(2);
};

function installBridge() {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (cmd: string, args?: { payload?: unknown }) => {
      if (cmd === "db_execute") return { ok: true, value: { rows: [] } };
      if (cmd === "narrative_extraction_capture_workspace_binding") {
        return { ok: true, value: { authorityInstanceId: "1" } };
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 0 } };
      }
      if (cmd === "save_scene_body_bundle") {
        h.saves.push(JSON.stringify(args?.payload ?? null));
        h.version += 1;
        return {
          ok: true,
          value: {
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            contentVersion: h.version,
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

async function mountPane() {
  const view = render(
    <LinearSceneBlock
      sceneId={SCENE_ID}
      scene={SCENE}
      isMounted
      isActive
      placeholderHeight={200}
      onHeightChange={() => {}}
      onFocus={() => {}}
    />,
  );
  const pm = await waitFor(
    () => {
      const el = view.container.querySelector<HTMLElement>(".ProseMirror");
      if (!el) throw new Error("ProseMirror not mounted");
      return el;
    },
    { timeout: 10_000 },
  );
  await waitFor(
    () => {
      const ed = latestEditor();
      if (!ed.isEditable) throw new Error("editor not editable yet");
      if (ed.state.doc.textContent !== "start") throw new Error("not loaded");
    },
    { timeout: 10_000 },
  );
  return { view, pm, editor: latestEditor() };
}

/** 次の生成の応答を、戻す関数（h.genRelease）が呼ばれるまで止める。 */
function holdGenerate() {
  let release!: () => void;
  h.genGate = new Promise<void>((r) => (release = r));
  h.genRelease = release;
}

/** 製品の slash command を発火し、生成（runGenerate → generate → generateInlineAi）を始める。 */
function triggerInlineAi(editor: TiptapEditor) {
  editor.view.dom.dispatchEvent(
    new CustomEvent("inlineai:slash-command", {
      detail: {
        command: {
          id: "continue",
          label: "続きを書く",
          description: "",
          mode: "insert",
          needsSelection: false,
          kind: "ai",
        },
      },
    }),
  );
}

/** 本文に未保存の文を入れ、生成を始め、生成文が本文に入るまで待つ（生成は止めたまま）。 */
async function typeAndStartGenerating(editor: TiptapEditor, pm: HTMLElement) {
  editor.commands.focus("end");
  await nextFrame();
  expect(document.activeElement).toBe(pm);
  await userEvent.keyboard("UNSAVED");
  holdGenerate();
  triggerInlineAi(editor);
  await waitFor(() => expect(h.genCalls).toBe(1));
  await waitFor(() =>
    expect(editor.state.doc.textContent).toContain("AI の生成文"),
  );
  expect(useInlineAiStore.getState().status).toBe("generating");
  expect(useInlineAiStore.getState().activeEditor).toBe(editor);
}

/** 生成の応答を返し、差分表示（diffShown）へ進める。 */
async function finishToDiff() {
  h.genRelease?.();
  await waitFor(() =>
    expect(useInlineAiStore.getState().status).toBe("diffShown"),
  );
}

beforeEach(() => {
  h.editors.length = 0;
  h.saves.length = 0;
  h.version = 0;
  h.genCalls = 0;
  h.genGate = null;
  h.genRelease = null;
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({
    path: "/inline-unmount.gdx",
    openRevision: 1,
  });
  // AI の監査は安定した作業場（activeWorkspacePath）が無いと送信前に止まる。
  useWorkspaceStore.setState({
    activeWorkspacePath: "/inline-unmount.gdx",
    activeWorkspaceName: "Inline Unmount",
    workspaceSwitchInProgress: false,
  });
  useEditorSessionStore.getState().resetForProject();
  useTreeStore.setState({
    nodes: [SCENE],
    scenes: [SCENE],
    activeSceneId: SCENE_ID,
    projectId: PROJECT_ID,
    nodePreviews: {},
    charCounts: {},
  });
  // 本文の提案（bodyWrite）を通す作品の方針。
  useProjectStore.setState({
    currentProjectId: PROJECT_ID,
    projects: [
      {
        id: PROJECT_ID,
        name: "Inline Unmount",
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true}}',
      } as never,
    ],
  });
});

afterEach(async () => {
  // 生成の応答を止めたままの試験を畳む（未解決の Promise を残さない）。
  h.genRelease?.();
  useInlineAiStore.getState().reset();
  discardAllAutoSaves();
  cleanup();
  await nextFrame();
  _resetDocumentSaveCoordinatorForTests();
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

/** 実配線の SceneEditor を、連続表示の場面を開いた状態で描く（幅は 1200px）。 */
function WindowedSceneEditor() {
  const { profile, ref } = useViewportProfile();
  return (
    <WorkspaceViewportProvider profile={profile}>
      <div ref={ref} style={{ width: "100%", height: "100vh" }}>
        <SceneEditor />
      </div>
    </WorkspaceViewportProvider>
  );
}

async function mountWindowed(
  extraTabIds: string[] = [],
): Promise<TiptapEditor> {
  await page.viewport(1200, 900);
  useTabStore.setState({
    isLinearMode: true,
    tabStateHydrated: true,
    tabs: [
      { nodeId: SCENE_ID, isPreview: false, contentType: "scene" },
      ...extraTabIds.map((id) => ({
        nodeId: id,
        isPreview: false,
        contentType: "scene" as const,
      })),
    ],
    activeTabId: SCENE_ID,
  });
  render(<WindowedSceneEditor />);
  await waitFor(
    () => {
      const ed = h.editors.at(-1) as TiptapEditor | undefined;
      if (!ed?.isEditable) throw new Error("editor not editable yet");
      if (ed.state.doc.textContent !== "start") throw new Error("not loaded");
    },
    { timeout: 10_000 },
  );
  expect(document.querySelector("[data-linear-virtual-row]")).not.toBeNull();
  return latestEditor();
}

/** 窓を 720px 未満へ狭め、連続表示（LinearEditorView の行）が外れるまで待つ。 */
async function narrowToPhone() {
  await page.viewport(600, 900);
  expect(window.innerWidth).toBeLessThan(720);
  await waitFor(
    () =>
      expect(document.querySelector("[data-linear-virtual-row]")).toBeNull(),
    { timeout: 5_000 },
  );
}

/** 行を含む縦の受け皿（overflow が効く祖先）を底まで動かし、scroll を通知する。 */
async function scrollToEnd(row: HTMLElement): Promise<HTMLElement> {
  let scroller: HTMLElement | null = row.parentElement;
  while (
    scroller &&
    !(
      scroller.scrollHeight > scroller.clientHeight &&
      /(auto|scroll)/.test(getComputedStyle(scroller).overflowY)
    )
  ) {
    scroller = scroller.parentElement;
  }
  if (!scroller) throw new Error("scroll container not found");
  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event("scroll"));
  await nextFrame();
  await nextFrame();
  return scroller;
}

describe("連続表示：開始前の本文と inline AI の生成・差分表示の間に、行が画面から外れたとき", () => {
  it("生成中に直接外しても、開始前に打った本文は保存に含まれ、生成文は含まれない", async () => {
    installBridge();
    const { view, pm, editor } = await mountPane();
    await typeAndStartGenerating(editor, pm);

    view.unmount();
    await sleep(AFTER_AUTOSAVE_WAIT_MS);
    expectTypedTextSavedOnce();
    expect(savedRaw()).not.toContain("AI の生成文");
  });

  it("差分表示のまま直接外しても、開始前に打った本文は保存に含まれ、生成文は含まれない", async () => {
    installBridge();
    const { view, pm, editor } = await mountPane();
    await typeAndStartGenerating(editor, pm);
    await finishToDiff();

    view.unmount();
    await sleep(AFTER_AUTOSAVE_WAIT_MS);
    expectTypedTextSavedOnce();
    expect(savedRaw()).not.toContain("AI の生成文");
  });

  it("窓を 720px 未満へ狭めて連続表示が外れても（生成中）、開始前の本文は保存に含まれ、生成文は含まれない", async () => {
    installBridge();
    const editor = await mountWindowed();
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) throw new Error("ProseMirror not mounted");
    await typeAndStartGenerating(editor, pm);

    await narrowToPhone();
    await sleep(AFTER_AUTOSAVE_WAIT_MS);
    expectTypedTextSavedOnce();
    expect(savedRaw()).not.toContain("AI の生成文");
  });

  it("窓を狭めて連続表示が外れても（差分表示）、開始前の本文は保存に含まれ、生成文は含まれない", async () => {
    installBridge();
    const editor = await mountWindowed();
    const pm = document.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) throw new Error("ProseMirror not mounted");
    await typeAndStartGenerating(editor, pm);
    await finishToDiff();

    await narrowToPhone();
    await sleep(AFTER_AUTOSAVE_WAIT_MS);
    expectTypedTextSavedOnce();
    expect(savedRaw()).not.toContain("AI の生成文");
  });

  it("実スクロールの後も、開始前の本文は保存に含まれ、生成文は含まれない", async () => {
    installBridge();
    useTreeStore.setState({
      nodes: [SCENE, ...EXTRA_SCENES],
      scenes: [SCENE, ...EXTRA_SCENES],
    });
    await mountWindowed(EXTRA_SCENES.map((scene) => scene.id));
    const row = document.querySelector<HTMLElement>(
      '[data-linear-virtual-row][data-index="0"]',
    );
    if (!row) throw new Error("the first row is not mounted");
    const pm = row.querySelector<HTMLElement>(".ProseMirror");
    if (!pm) throw new Error("ProseMirror not mounted in the first row");
    const editor = h.editors.find(
      (candidate) => (candidate as TiptapEditor).view.dom === pm,
    ) as TiptapEditor | undefined;
    if (!editor) throw new Error("the first row has no editor");
    await typeAndStartGenerating(editor, pm);

    // この harness では底へ動かしても全行が描画されたままで、行の外れはこの試験では確かめない。
    const scroller = await scrollToEnd(row);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    await waitFor(() =>
      expect(
        document.querySelector(
          `[data-linear-virtual-row][data-index="${EXTRA_SCENES.length}"]`,
        ),
      ).not.toBeNull(),
    );

    await finishToDiff();
    await sleep(AFTER_AUTOSAVE_WAIT_MS);
    expectTypedTextSavedOnce();
    expect(savedRaw()).not.toContain("AI の生成文");
  });
});
