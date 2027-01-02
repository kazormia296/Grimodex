/**
 * 改名の波及が場面（tree_nodes）を書いた後の、中央に開いている場面の保存。
 *
 * 背景：適用が場面の本文（scene-body）・題（node-title）・概要（node-synopsis）を書くと
 * tree_nodes.version が 1 件ごとに +1 される。以前の renameEngine の resync は項目
 * （codex-content／summary／notes）の面にしか通知せず、中央の EditorPane は読み込んだ時の版
 * （loadedVersion）のまま次の保存を送り、版の不一致で拒否され続けた（打った文が DB に残らない）。
 * 直した後は、resync が書いた場面の面（tree の DocumentKey）へも同じ契約で通知する：
 * 保存済みの面は 1 回読み直して適用後の版を取り、未保存の面は本文を保ったまま衝突の帯を出す。
 *
 * 実物：CodexManagementPanel（狭い幅＝詳細欄が本文を書く）、EditorPane（場面）、
 * CodexDetailContent、RenamePropagationDialog、renameEngine、tree／codex の store と api、
 * useAutoSave、ExternalEditConflictBanner、実 Chromium。
 * 偽物：native の IPC を BrowserMock（sql.js の実 SQL。tree_node_patch の版の拒否、
 * codex_rename_apply／undo の版の進め方は browser-mock.ts の実装）に置き換えている。
 * Electron の保存経路（save_scene_body_bundle）ではなく、web の経路（tree_node_patch）を通る。
 * どちらも tree_nodes.version を CAS で比べる（scene_body.rs と browser-mock.ts）。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor, screen } from "@testing-library/react";
import i18next from "@/lib/i18n";
import { userEvent } from "vitest/browser";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { toast } from "sonner";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  /** BrowserMock に届いた IPC の記録（失敗は ok:false と error）。 */
  log: [] as Record<string, unknown>[],
  /** 中央（場面の EditorPane）が文書を読んだ回数。 */
  loads: 0,
  loadCap: 30,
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

// 中央の読込みの回数を数える（実物をそのまま呼ぶ）。
vi.mock(
  "@/features/editor/document/loadEditorDocument",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/editor/document/loadEditorDocument")
      >();
    return {
      ...actual,
      loadEditorDocument: (
        ...args: Parameters<typeof actual.loadEditorDocument>
      ) => {
        h.loads += 1;
        if (h.loads > h.loadCap) return new Promise<never>(() => {});
        return actual.loadEditorDocument(...args);
      },
    };
  },
);

// 本文と関係のない一覧側の報告は出さない。
vi.mock("./CodexCandidatesReport", () => ({
  CodexCandidatesReport: () => null,
}));
vi.mock("./CodexIntegrityReport", () => ({
  CodexIntegrityReport: () => null,
}));

import { CodexManagementPanel } from "./CodexManagementPanel";
import { EditorPane } from "@/features/editor/EditorPane";
import { useCodexStore } from "./codexStore";
import { usePhaseStore } from "./phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useFocusedContentEditorStore } from "@/store/focusedContentEditorStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useRenamePropagationStore } from "./rename/renamePropagationStore";
import { createBrowserMock, type BrowserMock } from "@/lib/browser-mock";
import { installBrowserMock } from "@/lib/tauri";

const PROJECT_ID = "default-project";
const NARROW = 700;
const OLD = "Alice";
const NEW = "Bobby";
const SCENE_ID = "scene-s";
const OTHER_SCENE_ID = "scene-other";
const ENTRY_ID = "entry-e";

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

function textOf(content: unknown): string {
  const walk = (n: { text?: string; content?: unknown[] }): string =>
    n.text ?? (n.content ?? []).map((c) => walk(c as never)).join("");
  return walk(JSON.parse(content as string));
}
const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

let mock: BrowserMock | null = null;

/** BrowserMock の IPC を記録つきで包む（失敗は記録して投げ直す）。 */
function installRecordingMock(inner: BrowserMock) {
  installBrowserMock({
    invoke: async <T,>(cmd: string, args?: Record<string, unknown>) => {
      const interesting =
        cmd === "tree_node_patch" ||
        cmd === "codex_rename_apply" ||
        cmd === "codex_rename_undo" ||
        cmd === "codex_update" ||
        cmd === "save_scene_body_bundle";
      try {
        const result = await inner.invoke<T>(cmd, args);
        if (interesting) {
          const payload = (args?.payload ?? {}) as Record<string, unknown>;
          h.log.push({
            ev: cmd,
            ok: true,
            base: payload.baseVersion,
            ...(cmd === "codex_rename_apply" || cmd === "codex_rename_undo"
              ? {
                  updates: (payload.updates as Array<{ kind: string }>).map(
                    (u) => u.kind,
                  ),
                  bases: (
                    payload.updates as Array<{ baseVersion: number }>
                  ).map((u) => u.baseVersion),
                }
              : {}),
          });
        }
        return result;
      } catch (error) {
        if (interesting) {
          const payload = (args?.payload ?? {}) as Record<string, unknown>;
          h.log.push({
            ev: cmd,
            ok: false,
            base: payload.baseVersion,
            ...(cmd === "codex_rename_apply" || cmd === "codex_rename_undo"
              ? {
                  bases: (
                    payload.updates as Array<{ baseVersion: number }>
                  ).map((u) => u.baseVersion),
                }
              : {}),
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    },
  });
}

async function sql(
  text: string,
  params: unknown[] = [],
  method: "all" | "run" = "all",
): Promise<Record<string, unknown>[]> {
  const result = await mock!.invoke<{ rows?: Record<string, unknown>[] }>(
    "db_execute",
    { sql: text, params, method },
  );
  return result?.rows ?? [];
}

interface SceneSeed {
  id: string;
  title: string;
  synopsis?: string | null;
  body: string;
  sortOrder: string;
}

async function seedScene(seed: SceneSeed) {
  await sql(
    `INSERT INTO tree_nodes
      (id, project_id, node_type, title, synopsis, content, sort_order,
       version, char_count, created_at, updated_at)
     VALUES (?, ?, 'scene', ?, ?, ?, ?, 0, ?, '2026-01-01T00:00:00.000Z',
             '2026-01-01T00:00:00.000Z')`,
    [
      seed.id,
      PROJECT_ID,
      seed.title,
      seed.synopsis ?? null,
      doc(seed.body),
      seed.sortOrder,
      seed.body.length,
    ],
    "run",
  );
}

async function sceneRow(id: string) {
  const rows = await sql(
    `SELECT title, synopsis, content, version FROM tree_nodes WHERE id = ?`,
    [id],
  );
  const row = rows[0]!;
  return {
    title: row.title as string,
    synopsis: (row.synopsis as string | null) ?? null,
    text: textOf(row.content),
    version: Number(row.version),
  };
}

interface SetupOptions {
  /** 場面 S（中央に開く／開かない）。 */
  scene: Omit<SceneSeed, "id" | "sortOrder">;
  /** 項目 E の本文。 */
  entryContent?: string;
  /** 別の場面 S2（旧名を含む）を足す。 */
  otherScene?: Omit<SceneSeed, "id" | "sortOrder">;
  /** 中央に開く場面（null は開かない）。 */
  open: typeof SCENE_ID | typeof OTHER_SCENE_ID | null;
}

async function setup(options: SetupOptions) {
  h.editors.length = 0;
  h.log.length = 0;
  h.loads = 0;
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  mock = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installRecordingMock(mock);
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({
    path: "/dev/workspace",
    openRevision: 1,
  });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  usePhaseStore.getState().resetForProject();
  useRenamePropagationStore.getState().close();

  await sql(
    `INSERT INTO codex_entries
      (id, project_id, type, name, summary, content, aliases, version,
       created_at, updated_at)
     VALUES (?, ?, 'character', ?, '', ?, '[]', 0,
             '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    [ENTRY_ID, PROJECT_ID, OLD, doc(options.entryContent ?? "start.")],
    "run",
  );
  await seedScene({ ...options.scene, id: SCENE_ID, sortOrder: "a0" });
  if (options.otherScene) {
    await seedScene({
      ...options.otherScene,
      id: OTHER_SCENE_ID,
      sortOrder: "a1",
    });
  }

  // 実アプリと同じく、mount の前に tree と項目を実際の読込みで入れる。
  await useTreeStore.getState().reloadTreeOrThrow(PROJECT_ID);
  useTreeStore.setState({
    activeSceneId: options.open ?? undefined,
  });
  await useCodexStore.getState().loadEntries();
  const entry = useCodexStore.getState().entries.find((e) => e.id === ENTRY_ID);
  if (!entry) throw new Error("seeded entry was not loaded");
  useCodexStore.setState({ selectedEntry: entry });

  const tree = (openId: string | null) => (
    <div
      data-testid="host"
      style={{ width: NARROW * 2, height: 700, display: "flex" }}
    >
      <div
        data-testid="codex-host"
        style={{ width: NARROW, minWidth: 0, display: "flex" }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <CodexManagementPanel />
        </div>
      </div>
      <div
        data-testid="scene-host"
        style={{ width: NARROW, minWidth: 0, height: 700 }}
      >
        {openId ? (
          <EditorPane
            key={openId}
            nodeId={openId}
            contentType="scene"
            groupIndex={0}
            onFocus={() => {}}
          />
        ) : null}
      </div>
    </div>
  );
  const view = render(tree(options.open));
  /** 適用の後に、場面を中央へ開く（開いていなかった場合）。 */
  const openScene = (id: string) => {
    useTreeStore.setState({ activeSceneId: id });
    view.rerender(tree(id));
  };
  const editors = () =>
    (h.editors as TiptapEditor[]).filter(
      (e) => !e.isDestroyed && e.view.dom.isConnected,
    );
  const inCodexPanel = (e: TiptapEditor) =>
    !!e.view.dom.closest('[data-testid="codex-detail-panel"]');
  /** 中央の場面の editor。 */
  const scene = () => editors().find((e) => !inCodexPanel(e));
  const sceneReady = async (expected: string) => {
    await waitFor(
      () => {
        expect(scene()?.isEditable).toBe(true);
        expect(scene()!.state.doc.textContent).toBe(expected);
      },
      { timeout: 10_000 },
    );
    await sleep(100);
  };
  const typeAtEnd = async (editor: TiptapEditor, text: string) => {
    await userEvent.click(editor.view.dom);
    act(() => {
      editor.commands.focus("end");
    });
    await userEvent.keyboard(text);
  };
  const nameField = () =>
    view.getByTestId("codex-detail-name") as HTMLTextAreaElement;

  return { view, scene, sceneReady, typeAtEnd, nameField, openScene };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** 名前の欄を新名にして確定する（blur）。 */
async function commitName(s: Setup, name: string) {
  await userEvent.click(s.nameField());
  await userEvent.fill(s.nameField(), name);
  await userEvent.tab();
}

async function waitDialog(timeoutMs: number) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (useRenamePropagationStore.getState().pending) return true;
    await sleep(25);
  }
  return false;
}

/** 確認画面の「適用」を押し、閉じるのを待つ。製品が閉じたか（閉じなければ強制的に閉じて false）。 */
async function pressApply() {
  const dialogButtons = () =>
    [...document.querySelectorAll("button")].filter((b) =>
      b.closest('[role="dialog"]'),
    ) as HTMLButtonElement[];
  const findApply = () =>
    dialogButtons().find((b) =>
      /^(Apply \d+|\d+ 件を反映)$/.test((b.textContent ?? "").trim()),
    );
  let button = findApply();
  for (let i = 0; i < 100 && !button; i += 1) {
    await sleep(50);
    button = findApply();
  }
  if (!button) throw new Error("適用のボタンが見つからない");
  await userEvent.click(button);
  const started = performance.now();
  while (
    performance.now() - started < 6_000 &&
    useRenamePropagationStore.getState().pending
  ) {
    await sleep(50);
  }
  const closedByProduct = !useRenamePropagationStore.getState().pending;
  if (!closedByProduct) {
    act(() => {
      useRenamePropagationStore.getState().close();
    });
  }
  await sleep(300);
  return closedByProduct;
}

const logOf = () => JSON.stringify(h.log);
const renameApplyCalls = () =>
  h.log.filter((e) => e.ev === "codex_rename_apply");
/** tree の保存（場面の本文）への書込みの記録。 */
const treeWrites = () => h.log.filter((e) => e.ev === "tree_node_patch");

function spyToasts() {
  return { error: vi.spyOn(toast, "error") };
}
/** 保存の失敗の toast（autoSave.failed）。 */
const saveFailureToasts = (spies: ReturnType<typeof spyToasts>) =>
  spies.error.mock.calls.filter(
    (call) => call[0] !== "付箋を読み込めませんでした",
  );

afterEach(async () => {
  vi.restoreAllMocks();
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.getState().clear();
  useCodexStore.setState({ entries: [], selectedEntry: null });
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({ activeSceneId: undefined });
  useFocusedContentEditorStore.getState().setCurrent(null, null);
  useRenamePropagationStore.getState().close();
  useGlobalHistoryStore.getState().clear();
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  mock = null;
});

/** 中央の自動保存の間隔を変える（settings の cache だけ）。 */
async function withAutoSaveDelay(ms: string, run: () => Promise<void>) {
  const key = "editor.autoSaveDelay";
  const before = useSettingsStore.getState().cache[key];
  useSettingsStore.setState((state) => ({
    cache: { ...state.cache, [key]: ms },
  }));
  try {
    await run();
  } finally {
    useSettingsStore.setState((state) => {
      const cache = { ...state.cache };
      if (before === undefined) delete cache[key];
      else cache[key] = before;
      return { cache };
    });
  }
}

const T = 90_000;

/** 場面 S の本文の DB の値が、期待の文になるのを待つ。 */
async function waitSceneText(text: string, timeoutMs = 12_000) {
  await waitFor(
    async () => {
      expect((await sceneRow(SCENE_ID)).text, logOf()).toBe(text);
    },
    { timeout: timeoutMs },
  );
}

/** 中央の場面の、衝突の帯（ExternalEditConflictBanner）。 */
const sceneConflictBanner = () =>
  document.querySelector(
    '[data-testid="scene-host"] [data-testid="external-edit-conflict"]',
  );

/**
 * 中央の場面へ、未保存の文を足す。prepare は開いている editor を flush するので、確認画面が開いた
 * 後に足すと、適用の時に未保存（dirty）になる。自動保存の間隔を長くして、待つ間に保存が走らない
 * ようにする（走ると場面の版が進み、適用自体が版の不一致で落ちる）。
 */
async function typeUnsaved(editor: TiptapEditor, text: string) {
  act(() => {
    editor.chain().focus("end").insertContent(text).run();
  });
  await sleep(150);
}

/** 履歴の undo／redo を押す。失敗したら IPC の記録も添えて投げる。 */
async function replayHistory(direction: "undo" | "redo") {
  try {
    await act(async () => {
      await useGlobalHistoryStore.getState()[direction]();
    });
  } catch (error) {
    throw new Error(`${String(error)} ${logOf()}`, { cause: error });
  }
}

const SCENE_KEY = { kind: "tree", id: SCENE_ID, storage: "database" } as const;

/**
 * 直した後の挙動：適用が場面を書いて版が baseVersion → finalVersion に進むと、中央の場面は
 * 通知を受けて 1 回だけ読み直し、適用後の版を取る。打つ前に保存は走らず、打った文の保存は
 * 適用後の版で通り、2 回目も通る。
 */
async function expectSavePassesAfterRename(
  s: Setup,
  spies: ReturnType<typeof spyToasts>,
  expected: {
    /** 適用を押す直前の h.loads。 */
    loadsBefore: number;
    kinds: string[];
    finalVersion: number;
    dbText: string;
    editorText: string;
    title: string;
    synopsis: string | null;
  },
) {
  expect(
    renameApplyCalls().map((c) => c.updates),
    logOf(),
  ).toEqual([expected.kinds]);
  const applied = await sceneRow(SCENE_ID);
  expect(applied.version, logOf()).toBe(expected.finalVersion);
  expect(applied.title).toBe(expected.title);
  expect(applied.synopsis).toBe(expected.synopsis);
  expect(applied.text).toBe(expected.dbText);

  // 適用は中央の場面へ書込みを知らせ、中央はちょうど 1 回読み直して適用後の版を取る。
  await waitFor(() => expect(h.loads - expected.loadsBefore, logOf()).toBe(1), {
    timeout: 6_000,
  });
  await s.sceneReady(expected.editorText);
  await sleep(500);
  expect(h.loads - expected.loadsBefore, logOf()).toBe(1);
  // 打つ前に保存は走らない（読み直しは保存済みの面だけ）。衝突の帯も出ない。
  expect(treeWrites(), logOf()).toEqual([]);
  expect(useExternalWriteStore.getState().conflicts, logOf()).toEqual([]);

  // 打った文の保存は、適用後の版で通る。
  await s.typeAtEnd(s.scene()!, " (X)");
  await waitSceneText(`${expected.editorText} (X)`);
  expect(
    treeWrites().every((w) => w.ok === true),
    logOf(),
  ).toBe(true);
  expect(treeWrites()[0]!.base, logOf()).toBe(expected.finalVersion);
  const afterFirst = await sceneRow(SCENE_ID);
  expect(afterFirst.title).toBe(expected.title);
  expect(afterFirst.synopsis).toBe(expected.synopsis);

  // もう 1 回打っても通る（版は書込みごとに 1 ずつ進み、毎回それを送る）。
  await s.typeAtEnd(s.scene()!, " (Y)");
  await waitSceneText(`${expected.editorText} (X) (Y)`);
  expect(
    treeWrites().every((w) => w.ok === true),
    logOf(),
  ).toBe(true);
  treeWrites().forEach((w, index) => {
    expect(w.base, logOf()).toBe(expected.finalVersion + index);
  });
  expect(s.scene()!.state.doc.textContent).toBe(
    `${expected.editorText} (X) (Y)`,
  );
  expect(saveFailureToasts(spies), logOf()).toEqual([]);
  expect(useExternalWriteStore.getState().conflicts, logOf()).toEqual([]);
}

describe("改名の波及が場面を書いた後の、中央の場面の保存", () => {
  it(
    "C 対照：適用が場面を書かない（旧名は項目の本文にだけある）なら、中央の場面へ打った文の保存が通る",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: "Scene S", body: "scene start." },
          entryContent: `start. ${OLD}`,
          open: SCENE_ID,
        });
        await s.sceneReady("scene start.");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        expect(renameApplyCalls().map((c) => c.updates)).toEqual([
          ["codex-content"],
        ]);
        // 場面の版は進んでいない。
        expect((await sceneRow(SCENE_ID)).version).toBe(0);

        await s.typeAtEnd(s.scene()!, " (X)");
        await waitFor(
          async () => {
            expect((await sceneRow(SCENE_ID)).text, logOf()).toBe(
              "scene start. (X)",
            );
          },
          { timeout: 12_000 },
        );
        expect(
          treeWrites().every((w) => w.ok === true),
          logOf(),
        ).toBe(true);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
      });
    },
    T,
  );

  it(
    "B1 適用が中央の場面の題（node-title）を書いても、その場面へ打った文の保存が適用後の版で通り、DB に残る（2 回目も通る）",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: `${OLD} chapter`, body: "scene start." },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady("scene start.");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        const loadsBefore = h.loads;
        expect(await pressApply(), logOf()).toBe(true);
        await expectSavePassesAfterRename(s, spies, {
          loadsBefore,
          kinds: ["node-title"],
          finalVersion: 1,
          dbText: "scene start.",
          editorText: "scene start.",
          title: `${NEW} chapter`,
          synopsis: null,
        });
      });
    },
    T,
  );

  it(
    "B2 適用が中央の場面の概要（node-synopsis）を書いても、その場面へ打った文の保存が適用後の版で通り、DB に残る（2 回目も通る）",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: {
            title: "Scene S",
            synopsis: `${OLD} arrives.`,
            body: "scene start.",
          },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady("scene start.");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        const loadsBefore = h.loads;
        expect(await pressApply(), logOf()).toBe(true);
        await expectSavePassesAfterRename(s, spies, {
          loadsBefore,
          kinds: ["node-synopsis"],
          finalVersion: 1,
          dbText: "scene start.",
          editorText: "scene start.",
          title: "Scene S",
          synopsis: `${NEW} arrives.`,
        });
      });
    },
    T,
  );

  it(
    "A 適用が中央の場面の本文（scene-body）を書くと、画面は新名になり、その場面へ打った文の保存が適用後の版で通り、DB に残る（2 回目も通る）",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: "Scene S", body: `${OLD} walked.` },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        const loadsBefore = h.loads;
        expect(await pressApply(), logOf()).toBe(true);
        // 本文は live の写し（setLiveContent）と、通知による読み直しの両方で画面に届く。
        await expectSavePassesAfterRename(s, spies, {
          loadsBefore,
          kinds: ["scene-body"],
          finalVersion: 1,
          dbText: `${NEW} walked.`,
          editorText: `${NEW} walked.`,
          title: "Scene S",
          synopsis: null,
        });
      });
    },
    T,
  );

  it(
    "A2 本文・題・概要を全部選ぶと版は +3 になり、中央の場面へ打った文の保存は適用後の版で通り、DB に残る（2 回目も通る）",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: {
            title: `${OLD} chapter`,
            synopsis: `${OLD} arrives.`,
            body: `${OLD} walked.`,
          },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        const loadsBefore = h.loads;
        expect(await pressApply(), logOf()).toBe(true);
        // payload は集めた順（題 → 概要 → 本文）。native は sort key 順に処理し、1 件ごとに +1。
        // 通知は 3 件分でも 1 回（読込みの増分が 1）。
        await expectSavePassesAfterRename(s, spies, {
          loadsBefore,
          kinds: ["node-title", "node-synopsis", "scene-body"],
          finalVersion: 3,
          dbText: `${NEW} walked.`,
          editorText: `${NEW} walked.`,
          title: `${NEW} chapter`,
          synopsis: `${NEW} arrives.`,
        });
      });
    },
    T,
  );

  it(
    "E1 中央の場面の本文が未保存のまま、本文の改名を適用：衝突の帯が出て、打った文は失われない。残す（keep）を選ぶと保存が通る",
    async () => {
      await withAutoSaveDelay("8000", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: "Scene S", body: `${OLD} walked.` },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        // 確認画面が開いている間に、未保存の文を足す。
        await typeUnsaved(s.scene()!, " (U)");
        expect(await pressApply(), logOf()).toBe(true);
        expect(renameApplyCalls().map((c) => c.updates)).toEqual([
          ["scene-body"],
        ]);

        // 適用は DB の本文（打つ前の保存済みの本文）だけを書き換えた。
        const applied = await sceneRow(SCENE_ID);
        expect(applied.text, logOf()).toBe(`${NEW} walked.`);
        expect(applied.version).toBe(1);

        // 衝突の帯が出る。未保存の面には写しを当てない：打った文は、旧名のまま画面に残る。
        await waitFor(() => expect(sceneConflictBanner()).not.toBeNull());
        expect(
          useExternalWriteStore
            .getState()
            .conflicts.map((c) => [c.documentKey, c.domain, c.opType]),
          logOf(),
        ).toEqual([[SCENE_KEY, "tree", "node.update"]]);
        expect(s.scene()!.state.doc.textContent).toBe(`${OLD} walked. (U)`);
        // 帯を解決するまで、保存は走らない。
        expect(treeWrites(), logOf()).toEqual([]);

        // 「自分の本文を残す」：適用後の版を取り直し、打った文を保存する（改名はこの本文では上書きされる）。
        await act(async () => {
          (
            document.querySelector(
              '[data-testid="scene-host"] [data-testid="external-edit-keep"]',
            ) as HTMLButtonElement
          ).click();
        });
        const mine = await screen.findByText(
          i18next.t("externalWrite.merge.useMine"),
        );
        await act(async () => mine.click());
        await act(async () =>
          screen.getByText(i18next.t("externalWrite.merge.apply")).click(),
        );
        await waitSceneText(`${OLD} walked. (U)`, 20_000);
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 1]]);
        expect(sceneConflictBanner()).toBeNull();
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
      });
    },
    T,
  );

  it(
    "E2 題だけが書き換わる適用でも、中央の本文が未保存なら衝突の帯が出る（通知は場面全体の key）。残す（keep）を選ぶと、題を保ったまま保存が通る",
    async () => {
      await withAutoSaveDelay("8000", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: `${OLD} chapter`, body: "scene start." },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady("scene start.");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        await typeUnsaved(s.scene()!, " (U)");
        expect(await pressApply(), logOf()).toBe(true);
        expect(renameApplyCalls().map((c) => c.updates)).toEqual([
          ["node-title"],
        ]);
        const applied = await sceneRow(SCENE_ID);
        expect(applied.title).toBe(`${NEW} chapter`);
        expect(applied.text).toBe("scene start.");
        expect(applied.version).toBe(1);

        // 本文は書き換わっていないのに、本文が未保存なので帯が出る。打った文は残る。
        await waitFor(() => expect(sceneConflictBanner()).not.toBeNull());
        expect(
          useExternalWriteStore.getState().conflicts.map((c) => c.documentKey),
          logOf(),
        ).toEqual([SCENE_KEY]);
        expect(s.scene()!.state.doc.textContent).toBe("scene start. (U)");
        expect(treeWrites(), logOf()).toEqual([]);

        await act(async () => {
          (
            document.querySelector(
              '[data-testid="scene-host"] [data-testid="external-edit-keep"]',
            ) as HTMLButtonElement
          ).click();
        });
        await waitSceneText("scene start. (U)", 20_000);
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 1]]);
        // 題は新名のまま（本文の保存は題を書かない）。
        const final = await sceneRow(SCENE_ID);
        expect(final.title).toBe(`${NEW} chapter`);
        expect(sceneConflictBanner()).toBeNull();
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
      });
    },
    T,
  );

  it(
    "U1 適用を元に戻した（undo）後も、中央の場面へ打った文の保存が通る",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        // 1 つの場面に 1 種類（本文だけ）の更新にする。同じ場面の複数種（題・概要・本文）を一度に
        // 適用した後の undo／redo は U3 が見る。
        const s = await setup({
          scene: { title: "Scene S", body: `${OLD} walked.` },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        await s.sceneReady(`${NEW} walked.`);
        expect((await sceneRow(SCENE_ID)).version).toBe(1);

        const loadsBeforeUndo = h.loads;
        await replayHistory("undo");
        // undo は場面を元の値へ書き戻し（版は +1 でさらに進む）、中央の場面は読み直す。
        const undone = await sceneRow(SCENE_ID);
        expect(undone.text, logOf()).toBe(`${OLD} walked.`);
        expect(undone.version).toBe(2);
        await s.sceneReady(`${OLD} walked.`);
        await sleep(500);
        expect(h.loads - loadsBeforeUndo, logOf()).toBe(1);
        expect(treeWrites(), logOf()).toEqual([]);

        await s.typeAtEnd(s.scene()!, " (X)");
        await waitSceneText(`${OLD} walked. (X)`);
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 2]]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      });
    },
    T,
  );

  it(
    "U2 元に戻した後にやり直し（redo）ても、中央の場面へ打った文の保存が通る",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: "Scene S", body: `${OLD} walked.` },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        await s.sceneReady(`${NEW} walked.`);

        await replayHistory("undo");
        await s.sceneReady(`${OLD} walked.`);

        const loadsBeforeRedo = h.loads;
        await replayHistory("redo");
        const redone = await sceneRow(SCENE_ID);
        expect(redone.text, logOf()).toBe(`${NEW} walked.`);
        expect(redone.version).toBe(3);
        await s.sceneReady(`${NEW} walked.`);
        await sleep(500);
        expect(h.loads - loadsBeforeRedo, logOf()).toBe(1);
        expect(treeWrites(), logOf()).toEqual([]);

        await s.typeAtEnd(s.scene()!, " (X)");
        await waitSceneText(`${NEW} walked. (X)`);
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 3]]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      });
    },
    T,
  );

  it(
    "U3 同じ場面の題・概要・本文を 1 回で適用した後の undo／redo が、版の不一致にならず通る（版は +3 ずつ進む）",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        // payload は題 → 概要 → 本文。native（と browser-mock）は sort key 順（本文 < 概要 < 題）に
        // 1 件ごと +1 するので、versions は payload の index 順に [3,2,1]。undo の baseVersion は
        // payload の最後の index の版（1）ではなく、集約の最大（3）でなければならない。
        const s = await setup({
          scene: {
            title: `${OLD} chapter`,
            synopsis: `${OLD} arrives.`,
            body: `${OLD} walked.`,
          },
          entryContent: "start.",
          open: SCENE_ID,
        });
        await s.sceneReady(`${OLD} walked.`);
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        await s.sceneReady(`${NEW} walked.`);
        const applied = await sceneRow(SCENE_ID);
        expect(applied.version, logOf()).toBe(3);

        await replayHistory("undo");
        const undone = await sceneRow(SCENE_ID);
        expect(undone, logOf()).toEqual({
          title: `${OLD} chapter`,
          synopsis: `${OLD} arrives.`,
          text: `${OLD} walked.`,
          version: 6,
        });
        await s.sceneReady(`${OLD} walked.`);

        await replayHistory("redo");
        const redone = await sceneRow(SCENE_ID);
        expect(redone, logOf()).toEqual({
          title: `${NEW} chapter`,
          synopsis: `${NEW} arrives.`,
          text: `${NEW} walked.`,
          version: 9,
        });
        await s.sceneReady(`${NEW} walked.`);

        // 適用（0）→ undo（3）→ redo（6）の baseVersion が、直前の書込み後の版になっている。
        expect(
          h.log
            .filter(
              (e) =>
                e.ev === "codex_rename_apply" || e.ev === "codex_rename_undo",
            )
            .map((e) => [e.ev, e.ok, e.bases]),
          logOf(),
        ).toEqual([
          ["codex_rename_apply", true, [0, 0, 0]],
          ["codex_rename_undo", true, [3, 3, 3]],
          ["codex_rename_apply", true, [6, 6, 6]],
        ]);

        // redo の後に打った文の保存も、その時の版（9）で通る。
        await s.typeAtEnd(s.scene()!, " (X)");
        await waitSceneText(`${NEW} walked. (X)`);
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 9]]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      });
    },
    T,
  );

  it(
    "D1 対照：適用が書いた場面が中央に開いていない間は版が問題にならず、適用の後に開いて打った文の保存は通る",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: {
            title: `${OLD} chapter`,
            synopsis: `${OLD} arrives.`,
            body: `${OLD} walked.`,
          },
          entryContent: "start.",
          open: null,
        });
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        expect(renameApplyCalls().map((c) => c.updates)).toEqual([
          ["node-title", "node-synopsis", "scene-body"],
        ]);
        expect((await sceneRow(SCENE_ID)).version).toBe(3);

        // 開いた時に DB の新しい版を読む。
        s.openScene(SCENE_ID);
        await s.sceneReady(`${NEW} walked.`);
        await s.typeAtEnd(s.scene()!, " (X)");
        await waitFor(
          async () => {
            expect((await sceneRow(SCENE_ID)).text, logOf()).toBe(
              `${NEW} walked. (X)`,
            );
          },
          { timeout: 12_000 },
        );
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 3]]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
      });
    },
    T,
  );

  it(
    "D2 対照：適用が書いた場面とは別の場面が中央に開いているなら、その場面へ打った文の保存は通る",
    async () => {
      await withAutoSaveDelay("300", async () => {
        const spies = spyToasts();
        const s = await setup({
          scene: { title: `${OLD} chapter`, body: `${OLD} walked.` },
          otherScene: { title: "Scene S2", body: "other start." },
          entryContent: "start.",
          open: OTHER_SCENE_ID,
        });
        await s.sceneReady("other start.");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);
        expect(renameApplyCalls().map((c) => c.updates)).toEqual([
          ["node-title", "scene-body"],
        ]);
        // 開いている S2 は書かれていない。
        expect((await sceneRow(OTHER_SCENE_ID)).version).toBe(0);

        await s.typeAtEnd(s.scene()!, " (X)");
        await waitFor(
          async () => {
            expect((await sceneRow(OTHER_SCENE_ID)).text, logOf()).toBe(
              "other start. (X)",
            );
          },
          { timeout: 12_000 },
        );
        expect(
          treeWrites().map((w) => [w.ok, w.base]),
          logOf(),
        ).toEqual([[true, 0]]);
        expect(saveFailureToasts(spies), logOf()).toEqual([]);
      });
    },
    T,
  );
});
