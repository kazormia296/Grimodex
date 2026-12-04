// @vitest-environment happy-dom
/**
 * 断片の同じ本文を詳細欄と中央タブで開いても、打った文が失われないこと：中央は
 * 詳細欄の下書きを保存させてから読み、持つ間の詳細欄は本文を読むだけにする。
 */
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
import { afterEach, describe, expect, it } from "vitest";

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
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import i18next from "i18next";

const PROJECT_ID = "snippet-project";
const SNIPPET_ID = "snippet-same";
type Row = Record<string, unknown>;
const h = Object.assign(paneMockState, {
  row: null as Row | null,
  saves: [] as string[],
  failBody: false,
});

function html(text: string) {
  return `<p>${text}</p>`;
}

function textFromHtml(value: string) {
  const div = document.createElement("div");
  div.innerHTML = value;
  return div.textContent ?? "";
}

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
      if (cmd === "snippet_update") {
        const payload = args!.payload!;
        const row = h.row!;
        if (h.failBody && payload.content !== undefined) {
          return { ok: false, error: "disk is full" };
        }
        if (Number(payload.baseVersion) !== Number(row.version)) {
          throw new Error("version conflict");
        }
        h.row = { ...row, ...payload, version: Number(row.version) + 1 };
        if (typeof payload.content === "string")
          h.saves.push(textFromHtml(payload.content));
        return {
          ok: true,
          value: {
            entityId: SNIPPET_ID,
            version: h.row.version,
            changeEventUid: `event-${h.row.version}`,
            maintenanceTransactionId: `tx-${h.row.version}`,
            undoJournalId: "",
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
  h.failBody = false;
  useSnippetStore.setState({
    entries: [row as unknown as Snippet],
    selectedSnippet: row as unknown as Snippet,
    pendingEntryId: null,
    isLoading: false,
  });
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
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
  await new Promise((resolve) => setTimeout(resolve, 30));
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
});

const notice = (view: ReturnType<typeof render>) =>
  view.container.querySelector('[data-testid="snippet-body-center-notice"]');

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

describe("断片を詳細欄と中央タブで同時に開く", { timeout: 35_000 }, () => {
  it("詳細欄で打ってすぐ中央を開いても、打った文を残す", async () => {
    const detail = await openDetail();
    await type(detailEditor(detail), "[D]");
    const { pane, editor } = openCentral();
    // 中央は詳細欄の下書きを保存させてから読む。
    await waitEditor(editor, "start.[D]");
    await type(editor()!, "[T]");
    await saveCentral(SNIPPET_ID);
    await waitFor(() => expect(savedText()).toBe("start.[D][T]"));
    await waitFor(() =>
      expect(detailEditor(detail).state.doc.textContent).toBe("start.[D][T]"),
    );
    pane.unmount();
  });

  it("中央で開いている間は、詳細欄の本文は読むだけで保存しない", async () => {
    const detail = await openDetail();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    await waitFor(() => expect(detailEditor(detail).isEditable).toBe(false));
    expect(notice(detail)).not.toBeNull();
    await type(editor()!, "[C]");
    await waitFor(() =>
      expect(detailEditor(detail).state.doc.textContent).toBe("start.[C]"),
    );
    // 読むだけの欄に別の経路で文が入っても、詳細欄は保存しない。
    await type(detailEditor(detail), "[X]");
    await saveCentral(SNIPPET_ID);
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(h.saves).toEqual(["start.[C]"]);
    pane.unmount();
  });

  it("中央で開いている間に詳細欄で題を変えても、中央の本文の保存が通る", async () => {
    const detail = await openDetail();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    await type(editor()!, "[C]");
    const title = detail.container.querySelector(
      '[data-testid="snippet-detail-title"]',
    ) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "renamed" } });
    await waitFor(() => expect(h.row!.title).toBe("renamed"), {
      timeout: 8_000,
    });
    await type(editor()!, "[T]");
    await saveCentral(SNIPPET_ID);
    await waitFor(() => expect(savedText()).toBe("start.[C][T]"));
    expect(h.row!.title).toBe("renamed");
    pane.unmount();
  });

  it("中央を閉じた後は、保存先から読み直してから編集できる", async () => {
    const detail = await openDetail();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    await type(editor()!, "[C]");
    await saveCentral(SNIPPET_ID);
    await waitFor(() => expect(savedText()).toBe("start.[C]"));
    pane.unmount();
    await waitFor(() => expect(detailEditor(detail).isEditable).toBe(true), {
      timeout: 8_000,
    });
    expect(notice(detail)).toBeNull();
    expect(detailEditor(detail).state.doc.textContent).toBe("start.[C]");
    await type(detailEditor(detail), "[D]");
    await waitFor(() => expect(savedText()).toBe("start.[C][D]"), {
      timeout: 8_000,
    });
  });

  it("詳細欄の保存に失敗した時は、中央は読まず、打った文は詳細欄に残る", async () => {
    const detail = await openDetail();
    h.failBody = true;
    await type(detailEditor(detail), "[D]");
    const { pane, editor } = openCentral();
    await waitFor(() =>
      expect(h.toasts).toContain(
        i18next.t("codex.detail.centerOpenSaveFailed"),
      ),
    );
    expect(editor()?.state.doc.textContent ?? "").toBe("");
    await waitFor(() => expect(detailEditor(detail).isEditable).toBe(true));
    expect(detailEditor(detail).state.doc.textContent).toBe("start.[D]");
    expect(savedText()).toBe("start.");
    h.failBody = false;
    pane.unmount();
  });
});
