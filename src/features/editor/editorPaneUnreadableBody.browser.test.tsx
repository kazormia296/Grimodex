/**
 * 中央の EditorPane が、schema で読めない本文の断片・年表の出来事を開いた時の見え方と入力
 * （実 Chromium）。
 *
 * 読込みに失敗した文書は、editor に残る本文が別の文書のものなら本文を隠して案内（role="alert"）
 * を出し、題名は入力欄にしない。同じ文書の再読込の失敗は、前の本文を読み取り専用で見せる。
 * 単体の試験（editorPaneUnreadableBody.test.tsx、happy-dom）は状態の値を見る。happy-dom は
 * CSS の `hidden`（display:none）を計算しないので、本当に隠れて入力が届かないことは
 * ここで実描画・実キー入力で確かめる。
 *
 * 実物のまま通す：EditorPane、中央の拡張、loader、readStoredBody、saveEditorDocument、
 * useAutoSave。偽物は IO 境界だけ（文書の読込み元＝DB 相当の行、native の IPC、DB 読み）。
 * 保存は IPC command（snippet_update／event_update）の呼出しとして数える。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { RenderResult } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import type { Editor as TiptapEditor, JSONContent } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { toast } from "sonner";

const PROJECT_ID = "project-1";
const ID_A = "entry-a";
const ID_B = "entry-b";
const ID_C = "entry-c";

type Kind = "snippet" | "chronicle_event";

type Row = { content: string; version: number; title: string };

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  /** DB 相当の行。保存の IPC がここへ書く。 */
  rows: {} as Record<
    string,
    { content: string; version: number; title: string }
  >,
  /** loader が読んだ文書の id（読込みの回数）。 */
  loads: [] as string[],
  /** 書込みの IPC command（snippet_update／event_update）。内容は保存した本文。 */
  writes: [] as { command: string; id: string; content: string }[],
  /** 読み取りの db_execute と付箋の一覧（読み取り）以外で呼ばれた command（書込みの取りこぼしを見る）。 */
  commands: [] as string[],
  /** 読込みを遅らせる（読込み中の画面を作る）。 */
  gate: null as Promise<void> | null,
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

// 実物の loader（readStoredBody を含む）を通し、読込み元の行だけを偽物にする。
vi.mock("@/features/editor/document/loadEditorDocument", async () => {
  const actual = await vi.importActual<
    typeof import("@/features/editor/document/loadEditorDocument")
  >("@/features/editor/document/loadEditorDocument");
  const row = (id: string) => {
    h.loads.push(id);
    const found = h.rows[id];
    if (!found) throw new Error(`no fake row: ${id}`);
    return found;
  };
  return {
    ...actual,
    loadEditorDocument: vi.fn(
      (
        target: Parameters<typeof actual.loadEditorDocument>[0],
        options?: Parameters<typeof actual.loadEditorDocument>[1],
      ) =>
        actual.loadEditorDocument(target, {
          ...options,
          services: {
            ...options?.services,
            snippet: {
              getSnippet: async (_projectId: string, id: string) => {
                await h.gate;
                const found = row(id);
                return { content: found.content, version: found.version };
              },
              getCurrentProjectId: () => "project-1",
            },
            chronicleEvent: {
              getEvent: async (_projectId: string, id: string) => {
                await h.gate;
                const found = row(id);
                return {
                  title: found.title,
                  detail: found.content,
                  version: found.version,
                };
              },
              getCurrentProjectId: () => "project-1",
            },
          },
        }),
    ),
  };
});

vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn(() => Promise.resolve(null)),
  pruneRevisions: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/features/codex/tagApi", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/codex/tagApi")>();
  return { ...actual, listEntryTags: vi.fn(() => Promise.resolve([])) };
});

// autosave の間隔だけ短くする（既定は 2000 ms。製品の値の意味は変えない）。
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
import { snippets } from "@/db/schema";
import type { Snippet } from "@/features/snippets/api";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useProjectStore } from "../project/projectStore";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore } from "./tabStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { debugLog } from "@/lib/debugLog";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "./editorSaveRegistry";
import { _resetTimelapseBodyWriteTailsForTests } from "@/features/timelapse/bodyWriteMode";
import { _resetRecorderForTests } from "@/features/timelapse/recorder";

const paragraph = (value: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text: value }],
});
const doc = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});

const TEXT_A = "読める本文A";
const TEXT_C = "読める本文C";
const TITLES: Record<string, string> = {
  [ID_A]: "題名A",
  [ID_B]: "題名B",
  [ID_C]: "題名C",
};
/** 断片は保存済みの HTML、年表は ProseMirror の JSON で持つ（保存の形は製品どおり）。 */
const readable = (kind: Kind, text: string): string =>
  kind === "snippet" ? `<p>${text}</p>` : JSON.stringify(doc(paragraph(text)));
/** schema に無い node 型を含む doc。TipTap の errorOnInvalidContent が失敗にする。 */
const UNREADABLE = JSON.stringify(
  doc(paragraph("読めない本文の原文"), {
    type: "futureNode",
    content: [{ type: "text", text: "未知の中身" }],
  }),
);
const TYPED = "打ったZZ";
/** 画面の言語の案内の文（翻訳の key のままなら辞書が読めていない）。 */
const failedNotice = () => {
  const text = i18next.t("sceneLoad.failedNotice");
  expect(text).not.toBe("sceneLoad.failedNotice");
  return text;
};

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/** 自動保存の間隔（300 ms）を十分に越えて待つ。 */
const settle = () => sleep(1_300);
const frames = async () => {
  await nextFrame();
  await nextFrame();
};

function latestEditor(): TiptapEditor {
  const e = h.editors.at(-1);
  if (!e) throw new Error("no editor was created");
  return e as TiptapEditor;
}

function snippetRow(id: string): Snippet {
  const row = h.rows[id]!;
  return {
    id,
    projectId: PROJECT_ID,
    title: row.title,
    content: row.content,
    tagsCache: null,
    contentSource: null,
    sceneId: null,
    sourceChatMessageId: null,
    usageCount: 0,
    version: row.version,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as Snippet;
}

function dbRow(source: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(getTableColumns(snippets))) {
    row[column.name] = key in source ? source[key] : null;
  }
  return row;
}

function installBridge(
  rejectEventUpdate?: (base: number | undefined) => Promise<string>,
) {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        payload?: {
          snippetId?: string;
          eventId?: string;
          content?: string;
          detail?: string;
          baseVersion?: number;
        };
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        if (!/^\s*select/i.test(sql)) h.commands.push(`db_execute:${sql}`);
        const id = Object.keys(h.rows).find((key) =>
          JSON.stringify(args ?? {}).includes(key),
        );
        if (/from "snippets"/.test(sql) && id) {
          return { ok: true, value: { rows: [dbRow(snippetRow(id))] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (cmd !== "editor_sticky_list") h.commands.push(cmd);
      if (cmd === "snippet_update" || cmd === "event_update") {
        const payload = args?.payload ?? {};
        const id =
          (cmd === "snippet_update" ? payload.snippetId : payload.eventId) ??
          "";
        const content =
          (cmd === "snippet_update" ? payload.content : payload.detail) ?? "";
        h.writes.push({ command: cmd, id, content });
        if (cmd === "event_update" && rejectEventUpdate) {
          return {
            ok: false,
            error: await rejectEventUpdate(payload.baseVersion),
          };
        }
        const row = h.rows[id];
        const version = Number(payload.baseVersion ?? 0) + 1;
        if (row) h.rows[id] = { ...row, content, version };
        return {
          ok: true,
          value: {
            entityId: id,
            version,
            changeEventUid: `${cmd}-change-event`,
            maintenanceTransactionId: `${cmd}-maintenance-tx`,
            undoJournalId: `${cmd}-undo-journal`,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

function seed(kind: Kind, rows: Record<string, string>) {
  h.rows = Object.fromEntries(
    Object.entries(rows).map(([id, content]): [string, Row] => [
      id,
      { content, version: 3, title: TITLES[id] ?? id },
    ]),
  );
  // 断片の題名は本文の読込みと別の置き場（snippetStore）から出る。年表は loader の title。
  if (kind === "snippet") {
    useSnippetStore.setState({
      entries: Object.keys(rows).map((id) => snippetRow(id)),
    });
  }
  useTabStore.setState({
    tabs: Object.keys(rows).map((nodeId) => ({
      nodeId,
      contentType: kind,
      isPreview: false,
    })) as never,
    activeTabId: Object.keys(rows)[0]!,
  });
}

const pane = (kind: Kind, id: string) => (
  <EditorPane
    nodeId={id}
    contentType={kind}
    groupIndex={0}
    onFocus={() => {}}
  />
);

/** 開いて、本文が editor に入るか読込みが終わるまで待つ。 */
async function open(
  kind: Kind,
  rows: Record<string, string>,
  first: string = Object.keys(rows)[0]!,
) {
  seed(kind, rows);
  const view = render(pane(kind, first));
  await waitFor(
    () => {
      expect(view.container.querySelector(".ProseMirror")).not.toBeNull();
      expect(h.loads.length).toBeGreaterThan(0);
      expect(
        view.container.querySelector('[data-editor-document-loading="false"]'),
      ).not.toBeNull();
    },
    { timeout: 10_000 },
  );
  await frames();
  return view;
}

/** 別の文書へ切り替える（同じ EditorPane の nodeId を変える）。 */
async function switchTo(view: RenderResult, kind: Kind, id: string) {
  const before = h.loads.length;
  useTabStore.setState({ activeTabId: id });
  view.rerender(pane(kind, id));
  await waitFor(() => expect(h.loads.length).toBeGreaterThan(before), {
    timeout: 10_000,
  });
  await waitFor(
    () =>
      expect(
        view.container.querySelector('[data-editor-document-loading="false"]'),
      ).not.toBeNull(),
    { timeout: 10_000 },
  );
  await frames();
}

const proseMirror = (view: RenderResult) =>
  view.container.querySelector<HTMLElement>(".ProseMirror")!;
const alerts = (view: RenderResult) =>
  Array.from(view.container.querySelectorAll<HTMLElement>('[role="alert"]'));
const failureNotice = (view: RenderResult) =>
  alerts(view).find((el) => el.textContent === failedNotice());
const titleInput = (view: RenderResult) =>
  view.container.querySelector<HTMLInputElement>("input");
/** 題名の表示（子を持たない div。入力欄の時は無い）。 */
const titleElement = (view: RenderResult, title: string) =>
  Array.from(view.container.querySelectorAll<HTMLElement>("div")).find(
    (el) => el.children.length === 0 && el.textContent === title,
  );

/** 実描画で見えている。 */
function expectVisible(el: HTMLElement) {
  expect(el.checkVisibility()).toBe(true);
  const rect = el.getBoundingClientRect();
  expect(rect.width).toBeGreaterThan(0);
  expect(rect.height).toBeGreaterThan(0);
}
/** 実描画で隠れている（display:none の祖先の下）。 */
function expectHidden(el: HTMLElement) {
  expect(el.checkVisibility()).toBe(false);
  const rect = el.getBoundingClientRect();
  expect(rect.width).toBe(0);
  expect(rect.height).toBe(0);
  expect(el.offsetParent).toBeNull();
}

/** 操作の間に、入力欄が一瞬でも DOM に入ったかの数（入って直ぐ消える描画も数える）。 */
function watchInputInsertions(root: HTMLElement) {
  let inserted = 0;
  const count = (records: MutationRecord[]) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (
          node instanceof HTMLInputElement ||
          (node instanceof HTMLElement && node.querySelector("input"))
        ) {
          inserted += 1;
        }
      }
    }
  };
  const observer = new MutationObserver(count);
  observer.observe(root, { childList: true, subtree: true });
  return () => {
    count(observer.takeRecords());
    observer.disconnect();
    return inserted;
  };
}

/** 題名の位置をクリックして、入力欄が一瞬でも開かないことを確かめる。 */
async function expectTitleStaysStatic(
  view: RenderResult,
  title: string,
): Promise<void> {
  const el = titleElement(view, title);
  expect(el, `題名「${title}」の表示`).toBeDefined();
  expect(el!.tagName).toBe("DIV");
  expect(el!.getAttribute("role")).toBeNull();
  expect(el!.tabIndex).toBe(-1);
  expectVisible(el!);
  const insertedInputs = watchInputInsertions(view.container);
  await userEvent.click(el!);
  await frames();
  expect(titleInput(view)).toBeNull();
  expect(insertedInputs()).toBe(0);
  expect(titleElement(view, title)).toBeDefined();
}

/**
 * 本文の領域（隠れている位置）に入力が届かない。クリックはその位置にある可視の要素
 * （案内・本文の枠）に当て、実キーを打つ。focus は ProseMirror に来ない。
 */
async function expectKeysDoNotReachBody(
  view: RenderResult,
  editor: TiptapEditor,
): Promise<void> {
  const pm = proseMirror(view);
  const before = editor.getText();
  const notice = failureNotice(view);
  if (notice) await userEvent.click(notice);
  const scroller =
    view.container.querySelector<HTMLElement>(".glass-editor-body");
  if (scroller) await userEvent.click(scroller);
  // display:none の要素は focus できない。
  pm.focus();
  editor.commands.focus("end");
  expect(document.activeElement).not.toBe(pm);
  await userEvent.keyboard(TYPED);
  await frames();
  expect(document.activeElement).not.toBe(pm);
  expect(editor.getText()).toBe(before);
  expect(editor.getText()).not.toContain("ZZ");
}

beforeEach(() => {
  h.editors.length = 0;
  h.rows = {};
  h.loads.length = 0;
  h.writes.length = 0;
  h.commands.length = 0;
  h.gate = null;
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/unreadable.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  useSnippetStore.setState({ entries: [] });
  installBridge();
});

afterEach(async () => {
  discardAllAutoSaves();
  cleanup();
  await nextFrame();
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetTimelapseBodyWriteTailsForTests();
  _resetRecorderForTests();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe.each<[string, Kind]>([
  ["断片", "snippet"],
  ["年表の出来事", "chronicle_event"],
])("中央の%sの読めない本文（実 Chromium）", (_name, kind) => {
  const key =
    kind === "snippet"
      ? ({ kind: "snippet", id: ID_A } as const)
      : ({ kind: "chronicle-event", id: ID_A } as const);
  const writeCommand = kind === "snippet" ? "snippet_update" : "event_update";

  it("読めない本文は本文が実際に見えず、案内が見え、題名は入力欄にならず、打っても保存されない", async () => {
    const view = await open(kind, { [ID_A]: UNREADABLE });
    const editor = latestEditor();
    const pm = proseMirror(view);

    // 本文の領域は実描画で隠れている（editor は外さず、枠ごと display:none）。
    expectHidden(pm);
    const wrapper = pm.closest<HTMLElement>("div.relative[hidden]");
    expect(wrapper).not.toBeNull();
    expect(getComputedStyle(wrapper!).display).toBe("none");
    expect(view.container.innerText).not.toContain("読めない本文の原文");

    // 案内は見える。
    const notice = failureNotice(view);
    expect(notice, "role=alert の案内").toBeDefined();
    expectVisible(notice!);

    // 題名は静的表示のまま。
    await expectTitleStaysStatic(view, TITLES[ID_A]!);

    // 本文の領域をクリックして打っても、本文にも DB にも届かない。
    expect(editor.isEditable).toBe(false);
    await expectKeysDoNotReachBody(view, editor);
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.commands).toEqual([]);
    expect(h.rows[ID_A]).toEqual({
      content: UNREADABLE,
      version: 3,
      title: TITLES[ID_A],
    });

    // 閉じても書かない（unmount の flush）。
    view.unmount();
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.rows[ID_A]!.content).toBe(UNREADABLE);
  }, 40_000);

  it("対照：読める本文は見えて、題名をクリックすると入力欄が開き、打った文字が保存される", async () => {
    const view = await open(kind, { [ID_A]: readable(kind, TEXT_A) });
    const editor = latestEditor();
    const pm = proseMirror(view);

    expectVisible(pm);
    expect(pm.closest("div.relative[hidden]")).toBeNull();
    expect(view.container.innerText).toContain(TEXT_A);
    expect(failureNotice(view)).toBeUndefined();
    expect(editor.isEditable).toBe(true);

    // 題名は役割付きの表示で、クリックすると入力欄が開く。
    const title = titleElement(view, TITLES[ID_A]!);
    expect(title).toBeDefined();
    expect(title!.getAttribute("role")).toBe("button");
    await userEvent.click(title!);
    await waitFor(() => expect(titleInput(view)).not.toBeNull());
    expect(titleInput(view)!.value).toBe(TITLES[ID_A]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(titleInput(view)).toBeNull());
    expect(h.writes).toEqual([]);

    // 本文をクリックして打つと、自動保存が走る。
    await userEvent.click(pm);
    await frames();
    expect(document.activeElement).toBe(pm);
    editor.commands.focus("end");
    await userEvent.keyboard(TYPED);
    expect(editor.getText()).toContain(TYPED);
    await waitFor(() => expect(h.writes.length).toBeGreaterThan(0), {
      timeout: 8_000,
    });
    expect(h.writes[0]).toMatchObject({ command: writeCommand, id: ID_A });
    expect(h.rows[ID_A]!.content).toContain(TYPED);
  }, 40_000);

  it("読める本文から読めない本文へ切り替えると前の本文が見えず案内が出て、戻ると本文が見え案内が消える", async () => {
    const readableA = readable(kind, TEXT_A);
    const readableC = readable(kind, TEXT_C);
    const view = await open(kind, {
      [ID_A]: readableA,
      [ID_B]: UNREADABLE,
      [ID_C]: readableC,
    });
    const editor = latestEditor();
    const pm = proseMirror(view);
    expectVisible(pm);
    expect(view.container.innerText).toContain(TEXT_A);
    expect(failureNotice(view)).toBeUndefined();

    // 読めない B：A の本文は editor に残るが、見えない。案内が出る。
    await switchTo(view, kind, ID_B);
    expect(proseMirror(view)).toBe(pm);
    expect(editor.getText()).toContain(TEXT_A);
    expectHidden(pm);
    expect(view.container.innerText).not.toContain(TEXT_A);
    const notice = failureNotice(view);
    expect(notice, "B の間の案内").toBeDefined();
    expectVisible(notice!);
    expect(editor.isEditable).toBe(false);
    await expectTitleStaysStatic(view, TITLES[ID_B]!);
    await expectKeysDoNotReachBody(view, editor);
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.rows[ID_A]!.content).toBe(readableA);
    expect(h.rows[ID_B]!.content).toBe(UNREADABLE);

    // 読める C へ：本文が見え、案内が消え、題名は入力欄を開ける。
    await switchTo(view, kind, ID_C);
    await waitFor(() => expect(editor.isEditable).toBe(true));
    expectVisible(pm);
    expect(pm.closest("div.relative[hidden]")).toBeNull();
    expect(view.container.innerText).toContain(TEXT_C);
    expect(failureNotice(view)).toBeUndefined();
    const title = titleElement(view, TITLES[ID_C]!);
    expect(title).toBeDefined();
    await userEvent.click(title!);
    await waitFor(() => expect(titleInput(view)).not.toBeNull());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(titleInput(view)).toBeNull());

    // A に戻っても同じ。
    await switchTo(view, kind, ID_B);
    expect(failureNotice(view)).toBeDefined();
    expectHidden(pm);
    await switchTo(view, kind, ID_A);
    await waitFor(() => expect(editor.isEditable).toBe(true));
    expectVisible(pm);
    expect(view.container.innerText).toContain(TEXT_A);
    expect(failureNotice(view)).toBeUndefined();

    await settle();
    expect(h.writes).toEqual([]);
    expect(h.rows[ID_B]!.content).toBe(UNREADABLE);
  }, 60_000);

  it("同じ文書の再読込の失敗は、前の本文を見せたまま読み取り専用にし、案内は出さず、題名も開かない", async () => {
    const readableA = readable(kind, TEXT_A);
    const view = await open(kind, { [ID_A]: readableA });
    const editor = latestEditor();
    const pm = proseMirror(view);
    expectVisible(pm);
    expect(editor.isEditable).toBe(true);

    // 外から読めない本文に書き換わり、同じ文書を再読込して失敗させる。
    h.rows[ID_A] = { content: UNREADABLE, version: 4, title: TITLES[ID_A]! };
    const loads = h.loads.length;
    useExternalWriteStore.getState().bumpReloadNonce(key);
    await waitFor(() => expect(h.loads.length).toBeGreaterThan(loads), {
      timeout: 10_000,
    });
    await waitFor(() => expect(editor.isEditable).toBe(false), {
      timeout: 10_000,
    });
    await frames();

    // 前の本文は見えたまま。案内は出ない。
    expectVisible(pm);
    expect(pm.closest("div.relative[hidden]")).toBeNull();
    expect(view.container.innerText).toContain(TEXT_A);
    expect(editor.getText()).toBe(TEXT_A);
    expect(failureNotice(view)).toBeUndefined();

    // 題名は入力欄にならない。本文をクリックして打っても変わらない。
    await expectTitleStaysStatic(view, TITLES[ID_A]!);
    await userEvent.click(pm);
    await userEvent.keyboard(TYPED);
    await frames();
    expect(editor.getText()).toBe(TEXT_A);
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.commands).toEqual([]);
    expect(h.rows[ID_A]).toEqual({
      content: UNREADABLE,
      version: 4,
      title: TITLES[ID_A],
    });

    view.unmount();
    await settle();
    expect(h.writes).toEqual([]);
  }, 40_000);
});

describe("中央の出来事の通知重複（実 Chromium）", () => {
  it.each([
    { name: "版違いは帯だけ", showsBanner: true },
    { name: "参加者変更の帯が先着した版違いはトースト", participants: true },
    { name: "合流した flush にも版違いを返す", showsBanner: true, join: true },
    { name: "通信失敗はトースト", offline: true },
    { name: "Undo 応答待ちの版違いはトースト", duringUndo: true },
  ])(
    "$name",
    async ({ showsBanner, participants, join, offline, duringUndo }) => {
      const key = { kind: "chronicle-event", id: ID_A } as const;
      const view = await open("chronicle_event", {
        [ID_A]: readable("chronicle_event", TEXT_A),
      });
      const editor = latestEditor();
      const reason = offline
        ? "IPC_BACKEND_UNAVAILABLE: connection failed"
        : `event '${ID_A}' version conflict: expected 3, found 4`;
      let refuse!: (error: string) => void;
      const response = new Promise<string>((resolve) => {
        refuse = resolve;
      });
      const rejectWrite = vi.fn((_base: number | undefined) => response);
      installBridge(rejectWrite);
      const toastError = vi.spyOn(toast, "error");
      const saveError = vi.spyOn(debugLog, "error");
      let finishUndo = () => {};
      let undo: Promise<void> | undefined;
      try {
        const banner = () => view.queryByTestId("external-edit-conflict");
        const outside = {
          ...h.rows[ID_A]!,
          content: readable("chronicle_event", "外の本文"),
          version: 4,
        };
        await userEvent.click(proseMirror(view));
        await userEvent.keyboard(`{End}${TYPED}`);
        h.rows[ID_A] = outside;
        await waitFor(
          () => expect(rejectWrite).toHaveBeenCalledExactlyOnceWith(3),
          {
            timeout: 8_000,
          },
        );
        expect(useGlobalHistoryStore.getState().isReplaying).toBe(false);
        expect(banner()).toBeNull();
        if (duringUndo) {
          useGlobalHistoryStore.getState().push({
            kind: "chronicle",
            label: "テストの Undo",
            undo: () =>
              new Promise<void>((resolve) => {
                finishUndo = resolve;
              }),
            redo: async () => {},
          });
          undo = useGlobalHistoryStore.getState().undo();
          expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
        }

        if (participants) {
          useExternalWriteStore.getState().pushConflict({
            documentKey: key,
            sceneId: ID_A,
            domain: "event",
            opType: "event.participants",
            entityId: ID_A,
          });
        }
        const flush = join ? flushAllAutoSaves() : null;
        // IPC を返しただけでなく、AutoSave がこの拒否を失敗と記録するまで待つ。
        refuse(reason);
        if (flush) {
          await expect(flush).rejects.toMatchObject({
            name: "AggregateError",
            message: reason,
            errors: [
              { name: "AlreadyNotifiedSaveError", cause: { message: reason } },
            ],
          });
        }
        await waitFor(() =>
          expect(saveError).toHaveBeenCalledWith(
            "AutoSave",
            "save failed",
            expect.stringContaining(reason),
          ),
        );
        if (showsBanner || participants) {
          expectVisible(await view.findByTestId("external-edit-conflict"));
          expect(useExternalWriteStore.getState().conflicts).toMatchObject([
            {
              documentKey: key,
              domain: "event",
              opType: participants ? "event.participants" : "event.update",
              entityId: ID_A,
            },
          ]);
        } else {
          expect(banner()).toBeNull();
          expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        }
        expect(editor.getText()).toBe(TEXT_A + TYPED);
        expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(
          true,
        );
        expect(h.commands).toEqual(["event_update"]);
        expect(h.writes).toEqual([
          {
            command: "event_update",
            id: ID_A,
            content: expect.stringContaining(TEXT_A + TYPED),
          },
        ]);
        expect(h.rows).toEqual({ [ID_A]: outside });
        const failedToast = i18next.t("autoSave.failed", { reason });
        expect(failedToast).not.toBe("autoSave.failed");
        expect(toastError.mock.calls).toEqual(
          showsBanner ? [] : [[failedToast]],
        );
      } finally {
        refuse(reason);
        finishUndo();
        if (undo) {
          await undo;
          useGlobalHistoryStore.getState().clear();
        }
        toastError.mockRestore();
        saveError.mockRestore();
      }
    },
    35_000,
  );
});

describe("中央の断片の題名の入力欄（実 Chromium）", () => {
  it("読込み中に開いた題名の入力欄は、失敗で消え、打った題名は保存されない", async () => {
    seed("snippet", { [ID_A]: UNREADABLE });
    let release = () => {};
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const view = render(pane("snippet", ID_A));

    // 読込み中：断片の題名は別の置き場から出ていて、入力欄を開ける。
    const title = await waitFor(
      () => {
        const el = titleElement(view, TITLES[ID_A]!);
        if (!el) throw new Error("題名がまだ出ていない");
        return el;
      },
      { timeout: 10_000 },
    );
    expect(
      view.container.querySelector('[data-editor-document-loading="true"]'),
    ).not.toBeNull();
    await userEvent.click(title);
    await waitFor(() => expect(titleInput(view)).not.toBeNull());
    await userEvent.keyboard("打った題名");
    expect(titleInput(view)!.value).toContain("打った題名");

    // 読込みが失敗すると、入力欄は消え、静的な題名だけが残る。
    h.gate = null;
    release();
    await waitFor(() => expect(failureNotice(view)).toBeDefined(), {
      timeout: 10_000,
    });
    await frames();
    expect(titleInput(view)).toBeNull();
    expect(titleElement(view, TITLES[ID_A]!)).toBeDefined();
    expect(view.container.innerText).not.toContain("打った題名");
    expectHidden(proseMirror(view));

    // 入力欄が閉じる時の blur でも、題名は保存されない。
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.commands).toEqual([]);
    expect(h.rows[ID_A]).toEqual({
      content: UNREADABLE,
      version: 3,
      title: TITLES[ID_A],
    });
    await expectTitleStaysStatic(view, TITLES[ID_A]!);
    view.unmount();
    await settle();
    expect(h.writes).toEqual([]);
    expect(h.commands).toEqual([]);
  }, 40_000);
});
