// @vitest-environment happy-dom
/**
 * 断片の同じ本文を詳細欄と中央タブで開いても、打った文が失われないこと：中央は
 * 詳細欄の下書きを保存させてから読み、持つ間の詳細欄は本文を読むだけにする。
 */
import {
  announcePersistedBinding,
  _resetRetainedEditorRecoveryDraftsForTests,
} from "./editorSaveRegistry";
import { createEditorInstanceId } from "./document/documentKey";
import { keepMineInStandaloneEditor } from "./standaloneKeepMine";
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EditorPane } from "./EditorPane";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { SnippetDetailContent } from "@/features/snippets/SnippetDetailContent";
import type { Snippet } from "@/features/snippets/api";
import { snippets } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { __resetAnnouncerForTest } from "@/lib/a11y/announcer";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";

const PROJECT_ID = "snippet-project";
const SNIPPET_ID = "snippet-same";
type Row = Record<string, unknown>;
const h = Object.assign(paneMockState, {
  row: null as Row | null,
  saves: [] as string[],
  failBody: false,
  failRead: false,
  gatedReads: 0,
  failTitle: false,
  /** 保存と読みを待たせる（保存の途中と、再読み込みの途中を作る）。 */
  saveGate: null as Promise<void> | null,
  readGate: null as Promise<void> | null,
  attempts: 0,
  journals: new Map<string, { before: Row; after: Row }>(),
});

function html(text: string) {
  return `<p>${text}</p>`;
}

function textFromHtml(value: string) {
  const div = document.createElement("div");
  div.innerHTML = value;
  return div.textContent ?? "";
}

const zz = { externalBodyAfterTitle: false };

function installBridge() {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: { sql?: string; params?: unknown[]; payload?: Row },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        if (/from "snippets"/.test(sql) && h.readGate) {
          h.gatedReads += 1;
          await h.readGate;
        }
        if (/from "snippets"/.test(sql) && h.failRead) {
          return { ok: false, error: "read failed" };
        }
        if (/from "snippets"/.test(sql) && h.row) {
          const columns = getTableColumns(snippets);
          return {
            ok: true,
            value: {
              rows: [
                Object.fromEntries(
                  Object.entries(columns).map(([key, column]) => [
                    column.name,
                    key in h.row! ? h.row![key] : null,
                  ]),
                ),
              ],
            },
          };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 1 } };
      }
      if (cmd === "agent_apply_undo_journal") {
        const payload = args!.payload!;
        const journal = h.journals.get(String(payload.journalId));
        if (journal) {
          const restored =
            payload.direction === "undo" ? journal.before : journal.after;
          h.row = { ...restored, version: Number(h.row!.version) + 1 };
        }
        return { ok: true, value: null };
      }
      if (cmd === "snippet_update") {
        const payload = args!.payload!;
        h.attempts += 1;
        const saveGate = h.saveGate;
        h.saveGate = null;
        if (saveGate) await saveGate;
        const row = h.row!;
        if (
          (h.failBody && payload.content !== undefined) ||
          (h.failTitle && payload.title !== undefined)
        ) {
          return { ok: false, error: "disk is full" };
        }
        if (Number(payload.baseVersion) !== Number(row.version)) {
          throw new Error("version conflict");
        }
        h.row = { ...row, ...payload, version: Number(row.version) + 1 };
        const written = Number(h.row.version);
        h.journals.set(`undo-${written}`, { before: row, after: h.row });
        // 題の書込みの直後、読み直しの前に、外が本文を書く。
        if (zz.externalBodyAfterTitle && payload.title !== undefined) {
          zz.externalBodyAfterTitle = false;
          h.row = { ...h.row, content: html("外の本文"), version: written + 1 };
          return {
            ok: true,
            value: {
              entityId: SNIPPET_ID,
              version: written,
              changeEventUid: `event-${written}`,
              maintenanceTransactionId: `tx-${written}`,
              undoJournalId: `undo-${written}`,
            },
          };
        }
        if (typeof payload.content === "string")
          h.saves.push(textFromHtml(payload.content));
        return {
          ok: true,
          value: {
            entityId: SNIPPET_ID,
            version: h.row.version,
            changeEventUid: `event-${h.row.version}`,
            maintenanceTransactionId: `tx-${h.row.version}`,
            undoJournalId: `undo-${written}`,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

function seed() {
  const row: Row = {
    id: SNIPPET_ID,
    projectId: PROJECT_ID,
    title: "same snippet",
    content: html("start."),
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    sceneId: null,
    sourceChatMessageId: null,
    contentSource: "human",
    tagsCache: "[]",
    usageCount: 0,
  };
  h.row = row;
  h.saves.length = 0;
  h.editors.length = 0;
  h.toasts.length = 0;
  __resetAnnouncerForTest();
  h.failBody = false;
  h.failTitle = false;
  h.saveGate = null;
  h.readGate = null;
  h.attempts = 0;
  h.journals.clear();
  useSnippetStore.setState({
    entries: [row as unknown as Snippet],
    selectedSnippet: row as unknown as Snippet,
    pendingEntryId: null,
    isLoading: false,
  });
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  useSceneContentStore.getState().resetForProject();
  useExternalWriteStore.setState({ conflicts: [] });
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  useTreeStore.setState({ projectId: PROJECT_ID });
  installBridge();
  return row as unknown as Snippet;
}

function Detail({ snippet }: { snippet: Snippet }) {
  return (
    <SnippetDetailContent
      snippet={snippet}
      onSave={(id, data, options) =>
        useSnippetStore.getState().update(id, data, options)
      }
      onDelete={() => {}}
    />
  );
}

function detailEditor(view: ReturnType<typeof render>): TiptapEditor {
  const dom = view.container.querySelector(
    '[data-testid="snippet-detail-content"] .ProseMirror',
  ) as (HTMLElement & { editor: TiptapEditor }) | null;
  expect(dom).not.toBeNull();
  return dom!.editor;
}

async function waitEditor(
  editor: () => TiptapEditor | undefined,
  text: string,
) {
  await waitFor(() => expect(editor()?.state.doc.textContent).toBe(text), {
    timeout: 8_000,
    interval: 10,
  });
}

async function type(editor: TiptapEditor, value: string) {
  act(() => editor.view.dom.dispatchEvent(new FocusEvent("focus")));
  act(() =>
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, value),
  );
}

async function saveCentral(id: string) {
  const { saveScene } = await import("./editorSaveRegistry");
  await act(async () => saveScene(id));
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  discardAllAutoSaves();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  await new Promise((resolve) => setTimeout(resolve, 30));
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
});

const savedText = () => textFromHtml(h.row!.content as string);

function openCentral() {
  const before = h.editors.length;
  const pane = render(
    <EditorPane
      nodeId={SNIPPET_ID}
      contentType="snippet"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  return {
    pane,
    editor: () => h.editors[before] as TiptapEditor | undefined,
  };
}

async function openDetail() {
  const detail = render(<Detail snippet={seed()} />);
  await waitFor(() =>
    expect(detailEditor(detail).state.doc.textContent).toBe("start."),
  );
  return detail;
}

describe("版通知の受け手: 断片", { timeout: 35_000 }, () => {
  const saveTitle = async (view: ReturnType<typeof render>, value: string) => {
    const title = view.container.querySelector(
      '[data-testid="snippet-detail-title"]',
    ) as HTMLInputElement;
    await act(async () => {
      fireEvent.focus(title);
      fireEvent.change(title, { target: { value } });
      fireEvent.blur(title);
    });
    await waitFor(() => expect(h.row!.title).toBe(value), { timeout: 8_000 });
  };

  it("A3 外の本文は、中央が未編集でも題保存後に中央が保存すると残る", async () => {
    const detail = await openDetail();
    const { editor } = openCentral();
    await waitEditor(editor, "start.");
    zz.externalBodyAfterTitle = true;
    await saveTitle(detail, "新しい題");
    await type(editor()!, "中央の追記");
    // 中央は外の本文を見ていないので、保存は拒まれる。打った文は中央に残る。
    await expect(saveCentral(SNIPPET_ID)).rejects.toThrow("not persisted");
    expect(savedText()).toBe("外の本文");
    expect(editor()!.state.doc.textContent).toContain("中央の追記");
  });

  it("A4 外の本文は、古い中央の前で詳細欄が読み直して題を保存しても残る", async () => {
    seed();
    const { editor } = openCentral();
    await waitEditor(editor, "start.");
    h.row = { ...h.row!, content: html("外の本文"), version: 1 };
    useSnippetStore.setState({
      entries: [h.row as unknown as Snippet],
      selectedSnippet: h.row as unknown as Snippet,
    });
    const detail = render(<Detail snippet={h.row as unknown as Snippet} />);
    await waitFor(() =>
      expect(detailEditor(detail).state.doc.textContent).toBe("外の本文"),
    );
    await saveTitle(detail, "題 after read");
    await type(editor()!, "中央の追記");
    await expect(saveCentral(SNIPPET_ID)).rejects.toThrow("not persisted");
    expect(savedText()).toBe("外の本文");
    expect(editor()!.state.doc.textContent).toContain("中央の追記");
  });

  it("B3 本文と題の保存を交互に2往復できる", async () => {
    const detail = await openDetail();
    const { editor } = openCentral();
    await waitEditor(editor, "start.");
    for (let i = 1; i <= 2; i += 1) {
      await type(editor()!, `中央${i}`);
      await saveCentral(SNIPPET_ID);
      await saveTitle(detail, `題${i}`);
    }
    expect(h.attempts).toBeGreaterThanOrEqual(4);
    expect(h.toasts).toHaveLength(0);
  });

  it("題の取り消しの後も、詳細欄の題と中央の本文を保存できる", async () => {
    const detail = await openDetail();
    const { editor } = openCentral();
    await waitEditor(editor, "start.");
    await saveTitle(detail, "題 before undo");
    expect(useGlobalHistoryStore.getState().past.length).toBeGreaterThan(0);
    await act(async () => useGlobalHistoryStore.getState().undo());
    await saveTitle(detail, "題 after undo");
    await type(editor()!, "中央 after undo");
    await saveCentral(SNIPPET_ID);
    expect(h.row!.title).toBe("題 after undo");
    expect(savedText()).toContain("中央 after undo");
    expect(h.toasts).toHaveLength(0);
  });
});

describe("競合の帯の「保持」: 断片", { timeout: 35_000 }, () => {
  const key = { kind: "snippet", id: SNIPPET_ID } as const;
  const external = (patch: Row) => {
    h.row = { ...h.row!, ...patch, version: Number(h.row!.version) + 1 };
  };
  const conflict = () =>
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: SNIPPET_ID,
        domain: "snippet",
        opType: "snippet.update",
        entityId: SNIPPET_ID,
      });
    });
  const banners = () => useExternalWriteStore.getState().conflicts.length;
  const keepCentral = () => act(() => keepMineInStandaloneEditor(key));
  const trySave = () => saveCentral(SNIPPET_ID).catch(() => {});

  beforeEach(() => {
    h.failRead = false;
  });

  async function central() {
    seed();
    const { editor } = openCentral();
    await waitEditor(editor, "start.");
    return () => editor()!;
  }

  it("打っていない中央は書かず、後で打っても帯を出して外の本文を残し、もう一度の保持で書く", async () => {
    const editor = await central();
    external({ content: html("外の本文") });
    await conflict();
    await keepCentral();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(savedText()).toBe("外の本文");
    act(() => useExternalWriteStore.setState({ conflicts: [] }));

    await type(editor(), "手元の追記");
    await trySave();
    expect(savedText()).toBe("外の本文");
    expect(editor().state.doc.textContent).toContain("手元の追記");
    expect(banners()).toBe(1);

    await keepCentral();
    act(() => useExternalWriteStore.setState({ conflicts: [] }));
    await trySave();
    await waitFor(() => expect(savedText()).toContain("手元の追記"), {
      timeout: 8_000,
    });
  });

  it("保存先の本文が表示と同じなら、保持の後の保存はそのまま通る", async () => {
    const editor = await central();
    external({ title: "外の題" });
    await conflict();
    await keepCentral();
    act(() => useExternalWriteStore.setState({ conflicts: [] }));
    await type(editor(), "追記");
    await trySave();
    await waitFor(() => expect(savedText()).toContain("追記"), {
      timeout: 8_000,
    });
    expect(h.row!.title).toBe("外の題");
  });

  it("相手が表示と同じ本文を保存した後は、印が残らず保存できる", async () => {
    const editor = await central();
    external({ content: html("外の本文") });
    await conflict();
    await keepCentral();
    act(() => useExternalWriteStore.setState({ conflicts: [] }));
    external({ content: html("start.") });
    await act(async () => {
      announcePersistedBinding(
        key,
        createEditorInstanceId("peer"),
        { ...key, loadedVersion: Number(h.row!.version) },
        editor().getJSON(),
      );
    });
    await type(editor(), "追記");
    await trySave();
    await waitFor(() => expect(savedText()).toContain("追記"), {
      timeout: 8_000,
    });
    expect(banners()).toBe(0);
  });

  it("読みに失敗したら何も変えず、保持は失敗する", async () => {
    const editor = await central();
    external({ content: html("外の本文") });
    await conflict();
    h.failRead = true;
    await expect(keepMineInStandaloneEditor(key)).rejects.toThrow();
    h.failRead = false;
    expect(savedText()).toBe("外の本文");
    expect(banners()).toBe(1);
    expect(editor().state.doc.textContent).toBe("start.");
  });

  const titleInput = (view: ReturnType<typeof render>) =>
    view.container.querySelector(
      '[data-testid="snippet-detail-title"]',
    ) as HTMLInputElement;
  async function keepDetail(view: ReturnType<typeof render>) {
    await act(async () => {
      fireEvent.click(view.getByTestId("external-edit-keep"));
    });
    await waitFor(() => expect(banners()).toBe(0), { timeout: 8_000 });
  }

  it("詳細欄は打った題だけを書き、打っていない本文の外の値を残す。本文を打てば帯", async () => {
    const detail = await openDetail();
    act(() => {
      fireEvent.focus(titleInput(detail));
      fireEvent.change(titleInput(detail), { target: { value: "手元の題" } });
    });
    external({ content: html("外の本文") });
    await conflict();
    await keepDetail(detail);
    await waitFor(() => expect(h.row!.title).toBe("手元の題"), {
      timeout: 8_000,
    });
    expect(savedText()).toBe("外の本文");

    await type(detailEditor(detail), "手元の追記");
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    expect(savedText()).toBe("外の本文");
    expect(detailEditor(detail).state.doc.textContent).toContain("手元の追記");
  });

  it("題の照合を待つ間に打ち始めた本文も、照合してから書く", async () => {
    const detail = await openDetail();
    external({ content: html("外の本文") });
    await conflict();
    await keepDetail(detail);
    let release!: () => void;
    h.gatedReads = 0;
    h.readGate = new Promise<void>((resolve) => (release = resolve));
    await act(async () => {
      fireEvent.focus(titleInput(detail));
      fireEvent.change(titleInput(detail), { target: { value: "手元の題" } });
      fireEvent.blur(titleInput(detail));
    });
    // 題だけの照合の読みが待ちに入ってから、本文を打つ。
    await waitFor(() => expect(h.gatedReads).toBeGreaterThan(0), {
      timeout: 8_000,
    });
    await type(detailEditor(detail), "照合中の追記");
    h.readGate = null;
    await act(async () => release());
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(savedText()).toBe("外の本文");
  });

  // 保存の形（平文）が editor の書き出し（HTML）と違っても、打っていない本文は書かない。
  it("詳細欄の保持は、打っていない平文の本文を書き戻さない", async () => {
    const snippet = seed();
    h.row = { ...h.row!, content: "start." };
    const detail = render(
      <Detail snippet={{ ...snippet, content: "start." }} />,
    );
    await waitFor(() =>
      expect(detailEditor(detail).state.doc.textContent).toBe("start."),
    );
    external({ content: html("外の本文") });
    await conflict();
    await keepDetail(detail);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(savedText()).toBe("外の本文");
  });

  it.each([
    ["元に戻した", "元の題"],
    ["空にした", ""],
  ])("詳細欄で題を打って%s後の保持は、外の題を残す", async (_label, last) => {
    const detail = await openDetail();
    const original = titleInput(detail).value;
    act(() => {
      fireEvent.focus(titleInput(detail));
      fireEvent.change(titleInput(detail), { target: { value: "途中" } });
      fireEvent.change(titleInput(detail), {
        target: { value: last === "元の題" ? original : last },
      });
    });
    external({ title: "外の題" });
    await conflict();
    await keepDetail(detail);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(h.row!.title).toBe("外の題");
  });
});
