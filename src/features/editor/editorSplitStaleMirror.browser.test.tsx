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
import {
  Editor,
  type Editor as TiptapEditor,
  type JSONContent,
} from "@tiptap/core";

const SCENE_ID = "scene-split";
const PROJECT_ID = "project-1";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: { content: "", version: 0 },
  saves: [] as { baseVersion: number | undefined; ok: boolean }[],
  requests: 0,
  hold: null as Promise<void> | null,
  /** 止めた保存を流す。afterEach が呼ぶ。 */
  releases: [] as (() => void)[],
  autoSaveDelay: 300,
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
        autoSaveDelay: h.autoSaveDelay,
      }),
    };
  },
);

import { EditorPane } from "./EditorPane";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  announcePersistedBinding,
} from "./editorSaveRegistry";
import { createEditorInstanceId } from "./document/documentKey";
import type { Lineage } from "./document/splitLineage";
import { getEditorExtensions } from "./extensions";
import { BEAT_STREAM_META } from "./GeneratedProseBlockNode";
import { areSplitInlineAiDocumentsEqual } from "./inlineAi/prepareSplitInlineAi";
import { useTreeStore, type TreeNodeData } from "../tree/treeStore";
import { useProjectStore } from "../project/projectStore";
import { useEditorSessionStore } from "./editorSessionStore";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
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

const DOCUMENT_KEY = {
  kind: "tree",
  id: SCENE_ID,
  storage: "database",
} as const;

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
    h.releases.push(resolve);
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

async function openSplit(startText = "start") {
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
    // 本文の editor だけを見る。未配置ビートの欄にも editor があるため、pane の中の最初の editor では取り違える。
    const body = pane.querySelector("[data-editor-pane-body]");
    const editor = (h.editors as TiptapEditor[]).find(
      (e) => !e.isDestroyed && !!body && body.contains(e.view.dom),
    );
    if (!editor?.isEditable || editor.state.doc.textContent !== startText) {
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
  h.autoSaveDelay = 300;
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
  // 前の試験の未配置ビートを持ち越さない（欄の editor を本文の editor と取り違える）。
  useUnplacedBeatsStore.getState().resetForProject();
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
  // 試験が途中で落ちても、止めた rAF と保存を次へ持ち越さない。
  vi.restoreAllMocks();
  h.hold = null;
  for (const release of h.releases.splice(0)) release();
  discardAllAutoSaves();
  cleanup();
  await nextFrame();
  discardAllAutoSaves();
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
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
    // 左の予約が先に走る順を固定する（打鍵の間に保存が始まらない長さ）。
    h.autoSaveDelay = 1500;
    const { left, right } = await openSplit();
    await type(left, "AA");
    // 写し（rAF）を待たずに左右の両方へ打つ。これは自動で混ぜない食い違い。
    left.commands.insertContentAt(left.state.doc.content.size - 1, "XX");
    right.commands.insertContentAt(right.state.doc.content.size - 1, "BB");
    await waitFor(() => expect(dbText()).toBe("startAAXX"), { timeout: 8_000 });
    await waitFor(() => expect(h.saves.some((save) => !save.ok)).toBe(true), {
      timeout: 8_000,
    });
    await frames();

    await type(right, "CC");
    expect(left.state.doc.textContent).toBe("startAAXX");

    await type(left, "DD");
    await waitFor(() => expect(dbText()).toBe("startAAXXDD"), {
      timeout: 8_000,
    });
    await frames();
    await type(right, "EE");
    expect(left.state.doc.textContent).toBe("startAAXXDD");

    await type(left, "FF");
    await waitFor(() => expect(dbText()).toBe("startAAXXDDFF"), {
      timeout: 8_000,
    });
    expect(right.state.doc.textContent).toBe("startAABBCCEE");
  }, 40_000);
});

/** 製品の拡張一式の node と mark を一通り含む doc。末尾の段落は "start"。 */
const text = (value: string, ...marks: NonNullable<JSONContent["marks"]>) => ({
  type: "text",
  text: value,
  ...(marks.length ? { marks } : {}),
});
const paragraph = (...content: object[]) => ({ type: "paragraph", content });
const RICH_DOC: JSONContent = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 2 }, content: [text("見出し")] },
    paragraph(
      text("印", {
        type: "foreshadowSetup",
        attrs: { setupId: "s1", foreshadowId: "f1", baseVersion: 1 },
      }),
      text("傍点", { type: "emphasisDots" }),
      text("12", { type: "tcy" }),
      text("AI の文", { type: "authorship", attrs: { source: "ai" } }),
      text("太字", { type: "bold" }),
      { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
      { type: "hardBreak" },
      text("改行の後"),
    ),
    { type: "sceneBreak" },
    {
      type: "sceneBeat",
      attrs: { id: "beat-1", beatType: "free", pov: null, collapsed: false },
      content: [text("構成の意図")],
    },
    {
      type: "generatedProseBlock",
      attrs: { beatId: "beat-1", modified: false },
      content: [paragraph(text("生成された文"))],
    },
    {
      type: "bulletList",
      content: [{ type: "listItem", content: [paragraph(text("項目"))] }],
    },
    { type: "blockquote", content: [paragraph(text("引用"))] },
    paragraph(text("start")),
  ],
};

const savedDoc = (receiver: TiptapEditor) =>
  receiver.schema.nodeFromJSON(JSON.parse(h.row.content));

/** 受け手の本文と保存した本文の一致（伏線の baseVersion を除く）。 */
const expectSameAsSaved = (receiver: TiptapEditor) => {
  const saved = savedDoc(receiver);
  expect(receiver.state.doc.toJSON()).toEqual(saved.toJSON());
  expect(areSplitInlineAiDocumentsEqual(receiver.state.doc, saved)).toBe(true);
};

const richStartText = () => {
  const { content } = JSON.parse(h.row.content) as { content: unknown[] };
  expect(content).toHaveLength(RICH_DOC.content!.length);
  const probe = new Editor({
    extensions: getEditorExtensions(),
    content: RICH_DOC,
  });
  const value = probe.state.doc.textContent;
  probe.destroy();
  return value;
};

describe("分割表示の同じ場面：左で打って右で打つ（製品の拡張一式）", () => {
  beforeEach(() => {
    h.row = { content: JSON.stringify(RICH_DOC), version: 0 };
    // 読込み時の配置ビートの preview の埋め戻しは、この試験の対象ではない。
    useTreeStore.setState({
      nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
    });
  });

  it("打鍵が写しより後の順：写しは保存した本文と一致し、両方の文が保存される", async () => {
    const { left, right } = await openSplit(richStartText());
    const releaseSave = holdSaves();
    // 改行、青空文庫のルビ、括弧の補完を通る打鍵。
    await type(left, "AA{Enter}｜青空《あおぞら》「");
    // 本文の中ほどの生成された文にも打つ（受け手の appendTransaction を通る）。
    let inside = -1;
    left.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "生成された文") inside = pos;
    });
    left.commands.insertContentAt(inside, "手直し");
    await frames();
    expect(right.state.doc.toJSON()).toEqual(left.state.doc.toJSON());
    await waitFor(() => expect(h.requests).toBe(1), { timeout: 8_000 });
    await type(right, "BB");
    releaseSave();

    await waitFor(() => expect(h.row.content).toContain("BB"), {
      timeout: 8_000,
    });
    await frames();
    await waitFor(() => {
      expectSameAsSaved(left);
      expectSameAsSaved(right);
    });
    expect(h.saves.every((save) => save.ok)).toBe(true);
  }, 40_000);

  it("打鍵が写しより先の順：食い違いは混ぜず、どちらの文も消えない", async () => {
    const start = richStartText();
    const { left, right } = await openSplit(start);
    const releaseFrames = holdFrames();
    left.commands.insertContentAt(left.state.doc.content.size - 1, "AA");
    right.commands.insertContentAt(right.state.doc.content.size - 1, "BB");
    releaseFrames();
    await waitFor(() => expect(h.saves.some((save) => !save.ok)).toBe(true), {
      timeout: 8_000,
    });
    await frames();

    expect(h.saves[0]!.ok).toBe(true);
    expect(h.row.content).toContain("AA");
    expect(h.row.content).not.toContain("BB");
    expect(left.state.doc.textContent).toBe(`${start}AA`);
    expect(right.state.doc.textContent).toBe(`${start}BB`);
    expect(h.saves.slice(1).map((save) => [save.baseVersion, save.ok])).toEqual(
      h.saves.slice(1).map(() => [0, false]),
    );
  }, 40_000);
});

/** AI の流し込みと同じ形（BEAT_STREAM_META）で、生成された文の中に足す。 */
function streamIntoGeneratedBlock(editor: TiptapEditor, value: string) {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text?.startsWith("生成された文")) {
      at = pos + node.nodeSize;
    }
  });
  expect(at).toBeGreaterThan(0);
  const tr = editor.state.tr.insertText(value, at);
  tr.setMeta(BEAT_STREAM_META, true);
  editor.view.dispatch(tr);
}

const modifiedFlags = (editor: TiptapEditor) => {
  const flags: boolean[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "generatedProseBlock") {
      flags.push(!!node.attrs.modified);
    }
  });
  return flags;
};

describe("分割表示の同じ場面：写しの適用と undo（製品の拡張一式）", () => {
  beforeEach(() => {
    h.autoSaveDelay = 60_000;
    h.row = { content: JSON.stringify(RICH_DOC), version: 0 };
    useTreeStore.setState({
      nodePreviews: { [SCENE_ID]: { placed: "[]", unplaced: null } },
    });
  });

  it("保存済みの受け手は、AI の流し込みを受けても modified を立てない", async () => {
    const { left, right } = await openSplit(richStartText());
    streamIntoGeneratedBlock(left, "追記");
    await frames();

    expect(modifiedFlags(left)).toEqual([false]);
    expect(modifiedFlags(right)).toEqual([false]);
    expect(right.state.doc.toJSON()).toEqual(left.state.doc.toJSON());
  }, 40_000);

  it("AI の文の中へ受けた写しは、帰属の印を落とさない", async () => {
    const { left, right } = await openSplit(richStartText());
    let at = -1;
    left.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === "AI の文") at = pos + 2;
    });
    // 相手の画面で、AI の帰属を持つ文字を AI の文の中に足す（貼り付けや採用と同じ形）。
    const mark = left.schema.marks.authorship!.create({ source: "ai" });
    const tr = left.state.tr.insert(at, left.schema.text("追加", [mark]));
    tr.setMeta("programmaticInsert", true);
    left.view.dispatch(tr);
    await frames();

    expect(right.state.doc.toJSON()).toEqual(left.state.doc.toJSON());
  }, 40_000);

  it("写しを受けてすぐ打っても、undo 1 回は打った文だけを戻し、相手の文は残る", async () => {
    const start = richStartText();
    const { left, right } = await openSplit(start);
    left.commands.insertContentAt(left.state.doc.content.size - 1, "AA");
    await frames();
    expect(right.state.doc.textContent).toBe(`${start}AA`);
    right.commands.insertContentAt(right.state.doc.content.size - 1, "BB");
    expect(right.state.doc.textContent).toBe(`${start}AABB`);
    right.commands.undo();

    expect(right.state.doc.textContent).toBe(`${start}AA`);
    expect(right.state.doc.toJSON()).toEqual(left.state.doc.toJSON());
  }, 40_000);
});

describe("分割表示の同じ場面：相手の本文を当てる追いつきは、変換中は待つ", () => {
  it("ビートだけで未保存の画面にも、変換中は写しを当てない", async () => {
    h.autoSaveDelay = 60_000;
    const { left } = await openSplit();
    // 本文は変えずに、未配置ビートの変更だけで未保存にする。
    useUnplacedBeatsStore.getState().addBeat(SCENE_ID, {
      id: "beat-unplaced",
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [{ type: "text", text: "beat" }],
    });
    await frames();
    const send = async () => {
      useSceneContentStore.getState().setLiveContent(
        DOCUMENT_KEY,
        { type: "doc", content: [paragraph(text("sent"))] },
        "other-sender",
        Object.assign(() => 0, { lineage: { other: 1 } }),
      );
      await frames();
    };
    left.view.dom.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "" }),
    );
    expect(left.view.composing).toBe(true);
    await send();
    expect(left.state.doc.textContent).toBe("start");

    left.view.dom.dispatchEvent(
      new CompositionEvent("compositionend", { data: "" }),
    );
    await waitFor(() => expect(left.view.composing).toBe(false));
    await send();
    expect(left.state.doc.textContent).toBe("sent");
  }, 40_000);

  it("変換中は本文も版も変えず、変換が終わった後に当てて版を進める", async () => {
    h.autoSaveDelay = 1500;
    const { left } = await openSplit();
    left.commands.focus("end");
    await nextFrame();
    // 左を未保存にする。相手の保存した本文は、左のこの打鍵を含む。
    let mine: Lineage | undefined;
    const unsubscribe = useSceneContentStore
      .getState()
      .subscribe(DOCUMENT_KEY, (_content, _source, reader) => {
        mine = reader?.lineage ?? mine;
      });
    left.commands.insertContentAt(left.state.doc.content.size - 1, "AA");
    await frames();
    unsubscribe();
    expect(mine).toBeDefined();
    const persisted = {
      type: "doc",
      content: [paragraph(text("startAAZZ"))],
    };
    left.view.dom.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "" }),
    );
    expect(left.view.composing).toBe(true);
    h.row = { content: JSON.stringify(persisted), version: 5 };
    announcePersistedBinding(
      DOCUMENT_KEY,
      createEditorInstanceId("other"),
      {
        kind: "tree",
        id: SCENE_ID,
        nodeType: "scene",
        storage: "database",
        loadedVersion: 5,
      },
      undefined,
      {
        baseVersion: 0,
        lineage: { ...mine, other: 1 },
        savedDoc: left.schema.nodeFromJSON(persisted),
      },
    );
    await frames();
    expect(left.state.doc.textContent).toBe("startAA");

    left.view.dom.dispatchEvent(
      new CompositionEvent("compositionend", { data: "" }),
    );
    await waitFor(() => expect(left.state.doc.textContent).toBe("startAAZZ"));
    await waitFor(() => expect(h.saves.length).toBeGreaterThan(0), {
      timeout: 8_000,
    });
    expect(h.saves[0]).toEqual({ baseVersion: 5, ok: true });
  }, 40_000);
});
