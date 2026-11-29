/**
 * 実 Chromium・製品の拡張一式で、分割表示の反対側の本文を受けた画面の「元に戻す・やり直し」が
 * 相手の文を消さないことを、実際の Mod-z で確かめる。
 *
 * 製品の EditorPane を 2 枚 mount し、onUpdate → sceneContentStore → rAF の写し →
 * 実 useAutoSave → saveEditorDocument → 実 persistSceneBody を実物のまま通す。
 * 偽物は scene の読み込みと native の IPC（版の検査は grimodex-db の scene_body.rs と同じ条件）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { redoDepth, undoDepth } from "@tiptap/pm/history";

const SCENE_ID = "scene-split-undo";
const PROJECT_ID = "project-1";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: { content: "", version: 0 },
  saves: [] as { baseVersion: number | undefined; ok: boolean }[],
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

// 読込時の placed beat preview の補完はこの試験と無関係なので書込みをしない。
vi.mock("@/features/editor/placedBeatPreviewBackfill", () => ({
  backfillPlacedBeatPreview: vi.fn(async (binding: unknown) => binding),
}));

vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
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
import { appendBeatChunk, ensureGeneratedBlock } from "./beat/insertBeatStream";
import { reorderUiKey } from "./reorder/reorderUiKey";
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

const paragraph = (text: string) => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const frames = async () => {
  for (let i = 0; i < 3; i++) await nextFrame();
};
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/** 自動保存の遅延（300ms）より長く待ち、後続の保存まで流す。 */
const settle = async () => {
  await sleep(900);
  await frames();
};

const jsonText = (json: unknown): string => {
  const node = json as { text?: string; content?: unknown[] };
  return node.text ?? (node.content ?? []).map(jsonText).join("");
};
const dbText = () => jsonText(JSON.parse(h.row.content));
const text = (editor: TiptapEditor) => editor.state.doc.textContent;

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
        const ok =
          payload.baseVersion == null || payload.baseVersion === h.row.version;
        h.saves.push({ baseVersion: payload.baseVersion, ok });
        if (!ok) {
          return {
            ok: false,
            error: `scene content conflict or scene not found in project: ${PROJECT_ID} / ${SCENE_ID}`,
          };
        }
        h.row = { content: payload.contentJson, version: h.row.version + 1 };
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

async function openSplit(doc: object) {
  h.row = { content: JSON.stringify(doc), version: 0 };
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
  const initial = jsonText(doc);
  const editorIn = (group: number) => {
    const pane = view.getByTestId(`pane-${group}`);
    const editor = (h.editors as TiptapEditor[]).find(
      (e) => !e.isDestroyed && pane.contains(e.view.dom),
    );
    if (!editor?.isEditable || text(editor) !== initial) {
      throw new Error(`pane ${group} is not loaded`);
    }
    return editor;
  };
  const editors = await waitFor(
    () => ({ left: editorIn(0), right: editorIn(1) }),
    { timeout: 10_000 },
  );
  // 後から登録する plugin（帰属・ごみ箱）が入るのを待つ。
  await sleep(100);
  return editors;
}

async function focus(editor: TiptapEditor) {
  editor.commands.focus();
  await nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
}

/** focus を移して末尾に実キー入力で打つ。 */
async function type(editor: TiptapEditor, input: string) {
  editor.commands.focus("end");
  await nextFrame();
  expect(document.activeElement).toBe(editor.view.dom);
  await userEvent.keyboard(input);
  await frames();
}

async function pressUndo(editor: TiptapEditor) {
  await focus(editor);
  await userEvent.keyboard("{Control>}z{/Control}");
  await frames();
}

async function pressRedo(editor: TiptapEditor) {
  await focus(editor);
  await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
  await frames();
}

const waitSaved = async (expected: string) => {
  await waitFor(() => expect(dbText()).toBe(expected), { timeout: 8_000 });
  await frames();
};

beforeEach(() => {
  h.editors.length = 0;
  h.saves.length = 0;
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

const startDoc = { type: "doc", content: [paragraph("start")] };

describe("分割表示の反対側の本文を受けた画面の元に戻す（実 Chromium）", () => {
  it("記録が空の画面でも、Mod-z と redo のキーは browser の元に戻すへ渡さない", async () => {
    const { left, right } = await openSplit(startDoc);
    await type(left, "LL");
    await waitSaved("startLL");
    await settle();
    expect(undoDepth(right.state)).toBe(0);
    expect(redoDepth(right.state)).toBe(0);

    const prevented: boolean[] = [];
    // editor の keymap より後（window の bubble）で、受け止められたかを見る。
    const record = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y") {
        prevented.push(event.defaultPrevented);
      }
    };
    window.addEventListener("keydown", record);
    try {
      await pressUndo(right);
      await pressRedo(right);
      await focus(right);
      await userEvent.keyboard("{Control>}y{/Control}");
      await frames();
    } finally {
      window.removeEventListener("keydown", record);
    }
    await settle();

    expect(prevented).toEqual([true, true, true]);
    expect(dbText()).toBe("startLL");
    expect(text(left)).toBe("startLL");
    expect(text(right)).toBe("startLL");
  }, 40_000);

  it("左で打って保存した後、触っていない右の Mod-z は何も変えない", async () => {
    const { left, right } = await openSplit(startDoc);
    await type(left, "LL");
    await waitSaved("startLL");
    await settle();
    const saves = h.saves.length;

    await pressUndo(right);
    await settle();

    expect(dbText()).toBe("startLL");
    expect(text(left)).toBe("startLL");
    expect(text(right)).toBe("startLL");
    expect(h.saves).toHaveLength(saves);
  }, 40_000);

  it("右、左の順に打って保存した後、右の Mod-z は何も戻さず、左の Mod-z は左の打鍵だけを戻す", async () => {
    const { left, right } = await openSplit(startDoc);
    await type(right, "RR");
    await waitSaved("startRR");
    await type(left, "LL");
    await waitSaved("startRRLL");
    await settle();

    await pressUndo(right);
    await settle();
    expect(dbText()).toBe("startRRLL");
    expect(text(left)).toBe("startRRLL");
    expect(text(right)).toBe("startRRLL");

    await pressUndo(left);
    await waitSaved("startRR");
    expect(text(left)).toBe("startRR");
    expect(text(right)).toBe("startRR");

    // 打った側では実際の Mod-Shift-z も効く（下の「やり直しが無い」を読むための対照）。
    await pressRedo(left);
    await waitSaved("startRRLL");
    expect(text(left)).toBe("startRRLL");
    expect(text(right)).toBe("startRRLL");
  }, 40_000);

  it("右で Alt+Shift を押している間に左の本文が届いても、離した後の右の Mod-z は相手の文を消さない", async () => {
    const { left, right } = await openSplit(startDoc);
    await focus(right);
    await userEvent.keyboard("{Alt>}{Shift>}");
    // 押下が効いて、右が押した時点の起点を持っていること。
    expect(reorderUiKey.getState(right.state)?.historySession).toBeTruthy();

    // 実キーで左に打つと focus が移るので、左の本文は command で足す。
    left.commands.insertContentAt(left.state.doc.content.size - 1, "LL");
    await waitSaved("startLL");
    await waitFor(() => expect(text(right)).toBe("startLL"));
    await settle();
    expect(document.activeElement).toBe(right.view.dom);

    await userEvent.keyboard("{/Shift}{/Alt}");
    await frames();
    expect(reorderUiKey.getState(right.state)?.historySession).toBeNull();
    const saves = h.saves.length;

    await pressUndo(right);
    await settle();

    expect(dbText()).toBe("startLL");
    expect(text(left)).toBe("startLL");
    expect(text(right)).toBe("startLL");
    expect(h.saves).toHaveLength(saves);
  }, 40_000);

  it("AI の流し込みを受けて plugin が step を追記しても、受け手の記録は空のまま", async () => {
    const doc = {
      type: "doc",
      content: [
        paragraph("start"),
        {
          type: "sceneBeat",
          attrs: { id: "beat-1" },
          content: [{ type: "text", text: "beat" }],
        },
        paragraph("end"),
      ],
    };
    const { left, right } = await openSplit(doc);
    // 受け手にやり直しの記録も残しておく。
    await type(right, "RR");
    await waitSaved("startbeatendRR");
    await pressUndo(right);
    await waitSaved("startbeatend");
    expect(redoDepth(right.state)).toBeGreaterThan(0);

    const modified = (editor: TiptapEditor) => {
      const out: boolean[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "generatedProseBlock") {
          out.push(node.attrs.modified as boolean);
        }
      });
      return out;
    };
    const marks = (editor: TiptapEditor) => {
      const out: string[] = [];
      editor.state.doc.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === "authorship") {
            out.push(`${node.text}:${mark.attrs.source as string}`);
          }
        }
      });
      return out;
    };
    let appendedSteps = 0;
    right.on("transaction", ({ appendedTransactions }) => {
      for (const tr of appendedTransactions) appendedSteps += tr.steps.length;
    });
    const expectEmptyHistory = () => {
      expect(undoDepth(right.state)).toBe(0);
      expect(redoDepth(right.state)).toBe(0);
    };
    const pressBoth = async () => {
      const before = text(right);
      await pressRedo(right);
      expect(text(right)).toBe(before);
      await pressUndo(right);
      expect(text(right)).toBe(before);
    };

    // 左で製品の流し込みの経路を通して生成ブロックに AI の本文を足す。
    expect(ensureGeneratedBlock(left, "beat-1")).not.toBeNull();
    await frames();
    for (const chunk of ["AI", "PROSE"]) {
      expect(
        appendBeatChunk(left, "beat-1", chunk, {
          model: "test-model",
          traceId: "trace-1",
          timestamp: "2026-07-28T00:00:00.000Z",
        }),
      ).toBe(true);
      await frames();
    }

    // 写しを受けた直後。受け手の plugin が step を追記している（modified を立てる）。
    expect(text(right)).toBe("startbeatAIPROSEend");
    expect(modified(left)).toEqual([false]);
    expect(modified(right)).toEqual([true]);
    expect(appendedSteps).toBeGreaterThan(0);
    // 帰属の印は送り手と同じ。
    expect(marks(left)).toEqual(["AIPROSE:ai"]);
    expect(marks(right)).toEqual(["AIPROSE:ai"]);
    expectEmptyHistory();
    await pressBoth();
    expect(text(left)).toBe("startbeatAIPROSEend");

    // 保存の通知の本文を当てた後も同じ。
    await waitSaved("startbeatAIPROSEend");
    await settle();
    const received = right.getJSON();
    const stored = h.row.content;
    expectEmptyHistory();
    await pressBoth();
    await settle();
    expect(right.getJSON()).toEqual(received);
    expect(text(left)).toBe("startbeatAIPROSEend");
    expect(h.row.content).toBe(stored);
  }, 60_000);
});
