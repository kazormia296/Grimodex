// @vitest-environment happy-dom
/**
 * 断片の同じ本文を詳細欄と中央タブで開いても、打った文が失われないこと：中央は
 * 詳細欄の下書きを保存させてから読み、持つ間の詳細欄は本文を読むだけにする。
 */
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { closeHistory } from "@tiptap/pm/history";
import { enqueueIpc } from "@/lib/ipcQueue";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as coverage from "@/features/timelapse/documentCoverage";

import { EditorPane } from "./EditorPane";
import { discardRegisteredDocumentDrafts } from "./editorSaveRegistry";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { createEditorInstanceId, detailDraftKey } from "./document/documentKey";
import { announcePersistedBinding } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  hasOtherLiveContentSubscriber,
  useSceneContentStore,
} from "./sceneContentStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { SnippetDetailContent } from "@/features/snippets/SnippetDetailContent";
import type { Snippet } from "@/features/snippets/api";
import { snippets } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import {
  __resetAnnouncerForTest,
  getAnnouncerState,
} from "@/lib/a11y/announcer";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { ExternalEditConflictBanner } from "./ExternalEditConflictBanner";
import { claimCenterBody } from "./centerBodyClaims";
import i18next from "i18next";

const PROJECT_ID = "snippet-project";
const SNIPPET_ID = "snippet-same";
type Row = Record<string, unknown>;
const h = Object.assign(paneMockState, {
  row: null as Row | null,
  saves: [] as string[],
  failBody: false,
  failTitle: false,
  failRead: false,
  /** 保存と読みを待たせる（保存の途中と、再読み込みの途中を作る）。 */
  saveGate: null as Promise<void> | null,
  readGate: null as Promise<void> | null,
  onReadGate: null as (() => void) | null,
  beforeSnippetRead: null as (() => Promise<void>) | null,
  attempts: 0,
  bases: [] as number[],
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
        const row = h.row;
        if (/from "snippets"/.test(sql) && h.beforeSnippetRead)
          await h.beforeSnippetRead();
        if (/from "snippets"/.test(sql) && h.readGate) {
          h.onReadGate?.();
          await h.readGate;
        }
        if (/from "snippets"/.test(sql) && h.failRead) {
          throw new Error("read failed");
        }
        if (
          /from "snippets"/.test(sql) &&
          row &&
          args?.params?.includes(row.id)
        ) {
          const columns = getTableColumns(snippets);
          return {
            ok: true,
            value: {
              rows: [
                Object.fromEntries(
                  Object.entries(columns).map(([key, column]) => [
                    column.name,
                    key in row ? row[key] : null,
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
        h.attempts += 1;
        h.bases.push(Number(payload.baseVersion));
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
        if (typeof payload.content === "string")
          h.saves.push(textFromHtml(payload.content));
        return {
          ok: true,
          value: {
            entityId: payload.snippetId,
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
  __resetAnnouncerForTest();
  h.failBody = false;
  h.failTitle = false;
  h.failRead = false;
  h.saveGate = null;
  h.readGate = null;
  h.onReadGate = null;
  h.beforeSnippetRead = null;
  h.attempts = 0;
  h.bases.length = 0;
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
  useExternalWriteStore.getState().clear();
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

function openCentral(groupIndex: 0 | 1 = 0) {
  const before = h.editors.length;
  const pane = render(
    <EditorPane
      nodeId={SNIPPET_ID}
      contentType="snippet"
      groupIndex={groupIndex}
      onFocus={() => {}}
    />,
  );
  return {
    pane,
    editor: () => h.editors[before] as TiptapEditor | undefined,
  };
}

/**
 * 中央が写しの受け口を付けるまで待つ（詳細欄の分と合わせて 2 つ）。本文の差し込みより後の
 * effect で付くので、本文だけを待って打つと、保存はされても詳細欄へ写らないことがある
 * （試験の命令は入力不可を素通りする）。
 */
async function waitCentralMirror() {
  await waitFor(() =>
    expect(
      hasOtherLiveContentSubscriber({ kind: "snippet", id: SNIPPET_ID }),
    ).toBe(true),
  );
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
    await waitCentralMirror();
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
    await waitCentralMirror();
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

  it("外れた詳細欄の失敗下書きを再保存してから中央を開く", async () => {
    const detail = await openDetail();
    h.failBody = true;
    await type(detailEditor(detail), "[D]");
    detail.unmount();
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    expect(savedText()).toBe("start.");
    h.failBody = false;

    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.[D]");
    expect(savedText()).toBe("start.[D]");
    await type(editor()!, "[E]");
    await saveCentral(SNIPPET_ID);
    await waitFor(() => expect(savedText()).toBe("start.[D][E]"));
    pane.unmount();
  });

  it("失敗が続く間は中央を開かず通知し、回復の読み上げもしない", async () => {
    const detail = await openDetail();
    h.failBody = true;
    await type(detailEditor(detail), "[D]");
    detail.unmount();
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));

    const { pane, editor } = openCentral();
    await waitFor(() =>
      expect(h.toasts).toContain(
        i18next.t("codex.detail.centerOpenSaveFailed"),
      ),
    );
    expect(editor()?.state.doc.textContent ?? "").toBe("");
    expect(getAnnouncerState().polite).not.toContain(
      i18next.t("autoSave.recovered"),
    );
    expect(savedText()).toBe("start.");
    pane.unmount();
  });

  it("欄が外れた後の全 flush は、本文と題の下書きを保存する", async () => {
    const detail = await openDetail();
    h.failBody = true;
    h.failTitle = true;
    await type(detailEditor(detail), "[D]");
    const title = detail.container.querySelector(
      '[data-testid="snippet-detail-title"]',
    ) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "renamed" } });
    detail.unmount();
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    expect(savedText()).toBe("start.");
    expect(h.row!.title).toBe("same snippet");

    h.failBody = false;
    h.failTitle = false;
    await act(async () => flushAllAutoSaves());
    expect(savedText()).toBe("start.[D]");
    expect(h.row!.title).toBe("renamed");
  });

  it.each([
    ["一覧にある", true],
    // 検索や絞り込みで、断片パネルの一覧に無い。
    ["一覧に無い", false],
  ])(
    "詳細欄の帯の「自分の版を残す」は、中央の本文を残す（断片が%s）",
    async (_label, listed) => {
      const detail = await openDetail();
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[C]");
      // 外の書込みで版が進み、衝突の帯が出る。
      h.row = { ...h.row!, content: html("outside."), version: 1 };
      act(() => {
        useSnippetStore.setState({
          entries: listed ? [h.row as unknown as Snippet] : [],
        });
        useExternalWriteStore.getState().pushConflict({
          documentKey: { kind: "snippet", id: SNIPPET_ID },
          sceneId: SNIPPET_ID,
          domain: "snippet",
          opType: "update",
          entityId: SNIPPET_ID,
        });
      });
      const keep = detail.container.querySelector(
        '[data-testid="external-edit-keep"]',
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(keep);
      });
      await waitFor(
        () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        { timeout: 8_000 },
      );
      // 解決後の別の flush でなく、この押下の完了で中央本文が保存されている。
      expect(savedText()).toBe("start.[C]");
      await saveCentral(SNIPPET_ID);
      await waitFor(() => expect(savedText()).toBe("start.[C]"), {
        timeout: 8_000,
      });
      pane.unmount();
    },
  );

  const titleInput = (view: ReturnType<typeof render>) =>
    view.container.querySelector(
      '[data-testid="snippet-detail-title"]',
    ) as HTMLInputElement;

  const key = { kind: "snippet", id: SNIPPET_ID } as const;
  const conflict = (documentKey: typeof key & { draftOnly?: true } = key) => ({
    documentKey,
    sceneId: key.id,
    entityId: key.id,
    domain: "snippet",
    opType: "update",
  });

  it.each(["読込", "保存成功"])(
    "中央で%s時の本文までUndoしたら、題だけを送り外の出典を残す",
    async (base) => {
      const detail = await openDetail();
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      if (base === "保存成功") {
        await type(editor()!, "[S]");
        await saveCentral(SNIPPET_ID);
      }
      const saved = editor()!.state.doc;
      act(() => editor()!.view.dispatch(closeHistory(editor()!.state.tr)));
      await type(editor()!, "[T]");
      act(() => expect(editor()!.commands.undo()).toBe(true));
      expect(editor()!.state.doc.eq(saved)).toBe(true);
      const outside = `<p><span data-authorship="ai" source="ai">${saved.textContent}</span></p>`;
      h.row = { ...h.row!, content: outside, version: 8 };
      const attempts = h.attempts;
      fireEvent.change(titleInput(detail), { target: { value: "題" } });
      act(() => useExternalWriteStore.getState().pushConflict(conflict()));
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(h.bases.slice(attempts)).toEqual([8]);
      expect(h.row).toMatchObject({
        title: "題",
        content: outside,
        version: 9,
      });
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      await type(editor()!, "[N]");
      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });
      expect(h.row!.content).toBe(outside);
      expect(h.attempts).toBe(attempts + 1);
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
      act(() => discardRegisteredDocumentDrafts(key));
      pane.unmount();
    },
  );

  it.each(["追記", "Undo"])(
    "中央のbridgeキュー待ちで%sしたら捕捉済みの古い本文を送らない",
    async (edit) => {
      const detail = await openDetail();
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[A]");
      h.row = { ...h.row!, content: html("外"), version: 8 };
      const a = conflict();
      act(() => useExternalWriteStore.getState().pushConflict(a));
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let reads = 0;
      h.beforeSnippetRead = async () => {
        if (++reads === 3) {
          for (let i = 0; i < 4; i++) void enqueueIpc("hold", () => gate, null);
        }
      };
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      await waitFor(() => expect(reads).toBe(3));
      expect(h.attempts).toBe(0);
      if (edit === "Undo")
        act(() => expect(editor()!.commands.undo()).toBe(true));
      else await type(editor()!, "[B]");
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
      await act(async () => release());
      expect(h.saves).toEqual(edit === "Undo" ? [] : ["start.[A][B]"]);
      expect(h.bases).toEqual(edit === "Undo" ? [] : [8]);
      expect(savedText()).toBe(edit === "Undo" ? "外" : "start.[A][B]");
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      pane.unmount();
    },
  );

  it("選出していない中央だけが閉じても専用帯の押下は題と選出本文を保存する", async () => {
    const detail = await openDetail();
    const left = openCentral();
    await waitEditor(left.editor, "start.");
    const right = openCentral(1);
    await waitEditor(right.editor, "start.");
    await type(left.editor()!, "[L]");
    fireEvent.change(titleInput(detail), { target: { value: "題" } });
    h.row = { ...h.row!, content: html("外"), version: 8 };
    const a = conflict(detailDraftKey(key));
    act(() => useExternalWriteStore.getState().pushConflict(a));
    let release!: () => void;
    h.readGate = new Promise<void>((r) => {
      release = r;
    });
    h.onReadGate = vi.fn();
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    expect(h.onReadGate).toHaveBeenCalled();
    right.pane.unmount();
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    await act(async () => release());
    expect(h.bases).toEqual([8, 9]);
    expect(savedText()).toBe("start.[L]");
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    left.pane.unmount();
  });

  it.each(["成功", "中央の読取で交替", "中央 writer の読取で離脱"])(
    "題→選出済み中央の本文：%s",
    async (scenario) => {
      const detail = await openDetail();
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[C]");
      fireEvent.change(titleInput(detail), { target: { value: "題" } });
      const key = { kind: "snippet", id: SNIPPET_ID } as const;
      const a = {
        documentKey: key,
        sceneId: key.id,
        entityId: key.id,
        domain: "snippet",
        opType: "update",
      };
      const b = { ...a };
      const store = useExternalWriteStore.getState();
      h.row = { ...h.row!, content: html("外"), version: 8 };
      act(() => store.pushConflict(a));
      let reads = 0;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const at = scenario === "中央 writer の読取で離脱" ? 5 : 4;
      h.beforeSnippetRead = async () => {
        if (++reads === at) await gate;
      };
      await act(async () =>
        fireEvent.click(
          detail.container.querySelector('[data-testid="external-edit-keep"]')!,
        ),
      );
      await waitFor(() => expect(reads).toBe(at));
      expect(h.bases).toEqual([8]);
      expect(h.row).toMatchObject({
        title: "題",
        content: html("外"),
        version: 9,
      });
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
      await act(async () => {
        if (scenario === "中央の読取で交替") {
          store.shiftConflict(key);
          store.pushConflict(b);
        }
        if (scenario === "中央 writer の読取で離脱") detail.unmount();
        release();
      });
      expect(h.bases).toEqual(scenario === "成功" ? [8, 9] : [8]);
      expect(savedText()).toBe(scenario === "成功" ? "start.[C]" : "外");
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(
        scenario === "成功"
          ? undefined
          : scenario === "中央の読取で交替"
            ? b
            : a,
      );
      act(() => discardRegisteredDocumentDrafts(key));
      pane.unmount();
    },
  );

  it("押下時にcleanの中央の読取待ちで初編集しても、外の本文を消さない", async () => {
    const detail = await openDetail();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    const key = { kind: "snippet", id: SNIPPET_ID } as const;
    const a = {
      documentKey: key,
      sceneId: key.id,
      entityId: key.id,
      domain: "snippet",
      opType: "update",
    };
    fireEvent.change(titleInput(detail), { target: { value: "題" } });
    h.row = { ...h.row!, content: html("外"), version: 8 };
    act(() => useExternalWriteStore.getState().pushConflict(a));
    let reads = 0,
      release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.beforeSnippetRead = async () => {
      if (++reads === 4) await gate;
    };
    await act(async () =>
      fireEvent.click(
        detail.container.querySelector('[data-testid="external-edit-keep"]')!,
      ),
    );
    await waitFor(() => expect(reads).toBe(4));
    await type(editor()!, "[C]");
    await act(async () => release());
    expect(h.bases).toEqual([8]);
    expect(h.row).toMatchObject({
      version: 9,
      title: "題",
      content: html("外"),
    });
    expect(editor()!.state.doc.textContent).toBe("start.[C]");
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    act(() => discardRegisteredDocumentDrafts(key));
    pane.unmount();
  });

  it("保持前に元に戻した本文は、読取中に再編集しても選択済みにならない", async () => {
    const detail = await openDetail();
    const editor = detailEditor(detail);
    await type(editor, "[D]");
    act(() => editor.commands.setContent(html("start."), { emitUpdate: true }));
    const key = { kind: "snippet", id: SNIPPET_ID } as const;
    const a = {
      documentKey: key,
      sceneId: key.id,
      entityId: key.id,
      domain: "snippet",
      opType: "update",
    };
    h.row = { ...h.row!, content: html("外"), version: 8 };
    act(() => useExternalWriteStore.getState().pushConflict(a));
    const before = h.toasts.length;
    let release!: () => void;
    h.readGate = new Promise<void>((r) => {
      release = r;
    });
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    await type(editor, "[B]");
    h.readGate = null;
    await act(async () => release());
    expect(h.attempts).toBe(0);
    expect(savedText()).toBe("外");
    expect(editor.state.doc.textContent).toBe("start.[B]");
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    expect(h.toasts).toHaveLength(before + 1);
  });

  it("選出した中央を外し別の中央だけが残っても、旧押下は転送されない", async () => {
    const detail = await openDetail();
    const old = openCentral();
    await waitEditor(old.editor, "start.");
    const next = openCentral(1);
    await waitEditor(next.editor, "start.");
    await type(old.editor()!, "[A]");
    const key = { kind: "snippet", id: SNIPPET_ID } as const;
    const a = {
      documentKey: key,
      sceneId: key.id,
      entityId: key.id,
      domain: "snippet",
      opType: "update",
    };
    h.row = { ...h.row!, content: html("外"), version: 8 };
    act(() => useExternalWriteStore.getState().pushConflict(a));
    let reads = 0,
      release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.beforeSnippetRead = async () => {
      if (++reads === 2) await gate;
    };
    await act(async () =>
      fireEvent.click(
        detail.container.querySelector('[data-testid="external-edit-keep"]')!,
      ),
    );
    await waitFor(() => expect(reads).toBe(2));
    old.pane.unmount();
    await type(next.editor()!, "[B]");
    await act(async () => release());
    expect(h.attempts).toBe(0);
    expect(savedText()).toBe("外");
    expect(next.editor()!.state.doc.textContent).toContain("[B]");
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    act(() => discardRegisteredDocumentDrafts(key));
    next.pane.unmount();
  });

  it.each(["成功", "拒否", "取消"])(
    "詳細本文の保持で開いたholdを%sでも解放する",
    async (mode) => {
      const detail = await openDetail();
      await type(detailEditor(detail), "[D]");
      const key = { kind: "snippet", id: SNIPPET_ID } as const;
      const a = {
        documentKey: key,
        sceneId: key.id,
        entityId: key.id,
        domain: "snippet",
        opType: "update",
      };
      const b = { ...a };
      const store = useExternalWriteStore.getState();
      act(() => store.pushConflict(a));
      const open = coverage.openOwnSaveCapture;
      let held = 0,
        committed = 0,
        opened = 0;
      const spy = vi
        .spyOn(coverage, "openOwnSaveCapture")
        .mockImplementation((opts) => {
          const capture = open(opts);
          let released = false;
          opened++;
          held++;
          return {
            ...capture,
            commit() {
              committed++;
              capture.commit();
            },
            release() {
              if (!released) held--;
              released = true;
              capture.release();
            },
          };
        });
      try {
        h.failBody = mode === "拒否";
        let reads = 0;
        h.beforeSnippetRead = async () => {
          if (++reads === 2 && mode === "取消") {
            store.shiftConflict(key);
            store.pushConflict(b);
          }
        };
        await act(async () =>
          fireEvent.click(detail.getByTestId("external-edit-keep")),
        );
        expect(opened).toBe(1);
        expect(held).toBe(0);
        expect(committed).toBe(mode === "成功" ? 1 : 0);
        expect(h.attempts).toBe(mode === "取消" ? 0 : 1);
        expect(savedText()).toBe(mode === "成功" ? "start.[D]" : "start.");
        expect(useExternalWriteStore.getState().conflicts[0]).toBe(
          mode === "成功" ? undefined : mode === "拒否" ? a : b,
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("押下時cleanの中央で保存→詳細の題→中央の追記を、自己成功版から保存する", async () => {
    const detail = await openDetail();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    const key = { kind: "snippet", id: SNIPPET_ID } as const;
    const a = {
      documentKey: key,
      sceneId: key.id,
      entityId: key.id,
      domain: "snippet",
      opType: "update",
    };
    h.row = { ...h.row!, version: 8 };
    act(() => useExternalWriteStore.getState().pushConflict(a));
    let reads = 0,
      read!: () => void,
      body!: () => void,
      title!: () => void;
    const gate = new Promise<void>((r) => {
      read = r;
    });
    h.beforeSnippetRead = async () => {
      if (++reads === 2) await gate;
    };
    await act(async () =>
      fireEvent.click(
        detail.container.querySelector('[data-testid="external-edit-keep"]')!,
      ),
    );
    await type(editor()!, "[1]");
    h.saveGate = new Promise<void>((r) => {
      body = r;
    });
    await act(async () => read());
    await waitFor(() => expect(h.bases).toEqual([8]));
    fireEvent.change(titleInput(detail), { target: { value: "題" } });
    h.saveGate = new Promise<void>((r) => {
      title = r;
    });
    await act(async () => body());
    await waitFor(() => expect(h.bases).toEqual([8, 9]));
    await type(editor()!, "[2]");
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    await act(async () => title());
    expect(h.bases).toEqual([8, 9, 10]);
    expect(savedText()).toBe("start.[1][2]");
    expect(h.row).toMatchObject({ title: "題", version: 11 });
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    pane.unmount();
  });

  it("題だけの失敗した下書きは、中央を塞がない", async () => {
    const detail = await openDetail();
    h.failTitle = true;
    fireEvent.change(titleInput(detail), { target: { value: "renamed" } });
    detail.unmount();
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));

    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");

    expect(h.toasts).not.toContain(
      i18next.t("codex.detail.centerOpenSaveFailed"),
    );
    h.failTitle = false;
    pane.unmount();
  });

  it("題だけの保存の失敗では、中央を開くのを止めない", async () => {
    const detail = await openDetail();
    h.failTitle = true;
    fireEvent.change(titleInput(detail), { target: { value: "renamed" } });
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    expect(h.toasts).not.toContain(
      i18next.t("codex.detail.centerOpenSaveFailed"),
    );
    h.failTitle = false;
    pane.unmount();
  });

  it("中央が読んだ後は、詳細欄に残った本文の予約を書かない", async () => {
    const detail = await openDetail();
    await type(detailEditor(detail), "[D]");
    // 読む前の保存を待たなかった中央があっても、読んだ後の本文は書かない。
    const claim = claimCenterBody("snippet", SNIPPET_ID);
    act(() => claim.takeOver());
    await new Promise((resolve) => setTimeout(resolve, 2_400));
    expect(h.saves).toEqual([]);
    act(() => claim.release());
  });

  it("題の下書きがある間に中央が閉じても、題の保存が通る", async () => {
    const detail = await openDetail();
    const claim = claimCenterBody("snippet", SNIPPET_ID);
    act(() => claim.takeOver());
    // 中央が本文を保存し、その通知は詳細欄に届かないままにする。
    h.row = { ...h.row!, content: html("from center."), version: 1 };
    fireEvent.change(titleInput(detail), { target: { value: "renamed" } });
    act(() => claim.release());
    await waitFor(() => expect(h.row!.title).toBe("renamed"), {
      timeout: 8_000,
    });
    expect(savedText()).toBe("from center.");
    await waitFor(() =>
      expect(detailEditor(detail).state.doc.textContent).toBe("from center."),
    );
  });
});

describe(
  "保存できなかった断片の文を、開き直した詳細欄に戻す（問 90）",
  { timeout: 35_000 },
  () => {
    type Field = "title" | "content";
    type View = ReturnType<typeof render>;
    const table = [
      ["題", "title"],
      ["本文", "content"],
    ] as const;
    const sleep = (ms: number) =>
      act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
    const input = (view: View) =>
      view.container.querySelector(
        '[data-testid="snippet-detail-title"]',
      ) as HTMLInputElement;
    const button = (view: View, which: "keep" | "reload") =>
      view.container.querySelector(
        `[data-testid="external-edit-${which}"]`,
      ) as HTMLButtonElement | null;
    const shown = (view: View, field: Field) =>
      field === "title"
        ? input(view).value
        : detailEditor(view).state.doc.textContent;
    const stored = (field: Field) =>
      field === "title" ? (h.row!.title as string) : savedText();
    const before = (field: Field) =>
      field === "title" ? "same snippet" : "start.";
    const draft = (field: Field) =>
      field === "title" ? "renamed" : "start.[D]";

    async function edit(view: View, field: Field) {
      if (field === "title") {
        fireEvent.change(input(view), { target: { value: "renamed" } });
      } else {
        await type(detailEditor(view), "[D]");
      }
    }
    async function typeMore(view: View, field: Field) {
      if (field === "title") {
        fireEvent.change(input(view), {
          target: { value: `${input(view).value}[N]` },
        });
      } else {
        await type(detailEditor(view), "[N]");
      }
    }
    function setFailing(fields: readonly Field[], failing: boolean) {
      h.failTitle = failing && fields.includes("title");
      h.failBody = failing && fields.includes("content");
    }
    async function leaveFailedDraft(...fields: readonly Field[]) {
      const view = await openDetail();
      setFailing(fields, true);
      for (const field of fields) await edit(view, field);
      const toasts = h.toasts.length;
      view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      setFailing(fields, false);
    }
    function reopen() {
      return render(<Detail snippet={h.row as unknown as Snippet} />);
    }
    function changeOutside(field: Field, text: string) {
      h.row = {
        ...h.row!,
        [field]: field === "title" ? text : html(text),
        version: Number(h.row!.version) + 1,
      };
    }
    async function waitShown(view: View, field: Field, text: string) {
      await waitFor(() => expect(shown(view, field)).toBe(text), {
        timeout: 8_000,
      });
    }
    async function waitStored(field: Field, text: string) {
      await waitFor(() => expect(stored(field)).toBe(text), { timeout: 8_000 });
    }

    it.each(table)(
      "%s：開き直した欄に戻り、保存される。後は帯を出さずに続けて書ける",
      async (_name, field) => {
        await leaveFailedDraft(field);
        expect(stored(field)).toBe(before(field));

        const view = reopen();

        await waitShown(view, field, draft(field));
        await waitStored(field, draft(field));
        await sleep(80);
        await typeMore(view, field);
        const typed = shown(view, field);
        await act(async () => flushAllAutoSaves());
        expect(stored(field)).toBe(typed);
        expect(typed).toContain("[N]");
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      },
    );

    it("題と本文の両方が失敗した時は、両方戻る", async () => {
      await leaveFailedDraft("title", "content");

      const view = reopen();

      await waitShown(view, "title", "renamed");
      await waitShown(view, "content", "start.[D]");
      await waitStored("title", "renamed");
      await waitStored("content", "start.[D]");
    });

    it("中央を開いていても題の帯は詳細欄だけに出て、再読み込みで中央の未保存の本文は残る", async () => {
      await leaveFailedDraft("title");
      changeOutside("title", "outside.");
      const central = openCentral();
      await waitEditor(central.editor, "start.");
      await type(central.editor()!, "[C]");

      const view = reopen();
      await waitFor(() => expect(button(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });
      // 中央の帯の部品は試験の土台で空にしてあるので、中央と同じ鍵で描いて見る。
      const centerBanner = render(
        <ExternalEditConflictBanner
          nodeId={SNIPPET_ID}
          documentKey={{ kind: "snippet", id: SNIPPET_ID }}
        />,
      );
      expect(button(centerBanner, "reload")).toBeNull();
      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });

      await waitFor(
        () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        { timeout: 8_000 },
      );
      await waitShown(view, "title", "outside.");
      expect(central.editor()!.state.doc.textContent).toBe("start.[C]");
      await act(async () => flushAllAutoSaves());
      expect(stored("content")).toBe("start.[C]");
      expect(stored("title")).toBe("outside.");
    });

    it("下書きの再読み込みの途中に外の書込みの衝突が出たら、そちらは残す", async () => {
      await leaveFailedDraft("title");
      changeOutside("title", "outside.");
      const view = reopen();
      await waitFor(() => expect(button(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });
      let open!: () => void;
      h.readGate = new Promise<void>((resolve) => {
        open = resolve;
      });
      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });

      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: { kind: "snippet", id: SNIPPET_ID },
          sceneId: SNIPPET_ID,
          domain: "snippet",
          opType: "update",
          entityId: SNIPPET_ID,
        }),
      );
      h.readGate = null;
      open();

      await waitShown(view, "title", "outside.");
      await sleep(80);
      expect(
        useExternalWriteStore
          .getState()
          .conflicts.map((conflict) => conflict.documentKey),
      ).toEqual([{ kind: "snippet", id: SNIPPET_ID }]);
    });

    it("題の帯が出ている間は、本文の保存も止める", async () => {
      await leaveFailedDraft("title");
      changeOutside("title", "outside.");
      const view = reopen();
      await waitFor(() => expect(button(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });

      await type(detailEditor(view), "[N]");
      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });
      await sleep(2_300);

      expect(stored("content")).toBe("start.");
    });

    it.each(table)(
      "%s：保存先が変わっていた時は帯を出し、「保持」で戻した文を保存する",
      async (_name, field) => {
        await leaveFailedDraft(field);
        changeOutside(field, "outside.");

        const view = reopen();

        await waitShown(view, field, draft(field));
        await waitFor(() => expect(button(view, "keep")).not.toBeNull());
        expect(stored(field)).toBe("outside.");
        await act(async () => {
          fireEvent.click(button(view, "keep")!);
        });
        await waitStored(field, draft(field));
      },
    );

    it.each(table)(
      "%s：帯で「DB から再読み込み」を選ぶと、戻した文を捨てて保存先を出す",
      async (_name, field) => {
        await leaveFailedDraft(field);
        changeOutside(field, "outside.");
        const view = reopen();
        await waitShown(view, field, draft(field));
        await waitFor(() => expect(button(view, "reload")).not.toBeNull());

        await act(async () => {
          fireEvent.click(button(view, "reload")!);
        });

        await waitShown(view, field, "outside.");
        await act(async () => flushAllAutoSaves());
        expect(stored(field)).toBe("outside.");
      },
    );

    it("中央のタブがその断片を持つ間は、本文は戻さず題は戻す", async () => {
      await leaveFailedDraft("title", "content");
      const claim = claimCenterBody("snippet", SNIPPET_ID);

      const view = reopen();

      await waitShown(view, "title", "renamed");
      await sleep(80);
      expect(shown(view, "content")).toBe("start.");
      expect(stored("content")).toBe("start.");
      act(() => claim.release());
    });

    it.each(table)(
      "%s：開き直した欄で打った後に失敗が決まった下書きは、打った文に重ねない",
      async (_name, field) => {
        const first = await openDetail();
        let settle!: () => void;
        h.saveGate = new Promise<void>((resolve) => (settle = resolve));
        setFailing([field], true);
        await edit(first, field);
        first.unmount();
        await waitFor(() => expect(h.attempts).toBe(1), { timeout: 8_000 });
        const view = reopen();
        await typeMore(view, field);
        const typed = shown(view, field);

        const toasts = h.toasts.length;
        await act(async () => settle());
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);

        await waitStored(field, typed);
        expect(shown(view, field)).toBe(typed);
        expect(typed).not.toContain("[D]");
        expect(typed).not.toContain("renamed");
      },
    );

    it.each(table)(
      "%s：再読み込みを読んでいる間に失敗が決まった下書きは移さず、次の開き直しで戻す",
      async (_name, field) => {
        const first = await openDetail();
        let settle!: () => void;
        h.saveGate = new Promise<void>((resolve) => (settle = resolve));
        setFailing([field], true);
        await edit(first, field);
        first.unmount();
        await waitFor(() => expect(h.attempts).toBe(1), { timeout: 8_000 });
        const view = reopen();
        await waitShown(view, field, before(field));
        let finishRead!: () => void;
        h.readGate = new Promise<void>((resolve) => (finishRead = resolve));
        act(() =>
          useExternalWriteStore
            .getState()
            .bumpReloadNonce({ kind: "snippet", id: SNIPPET_ID }),
        );

        const toasts = h.toasts.length;
        await act(async () => settle());
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);
        await sleep(80);
        h.readGate = null;
        await act(async () => finishRead());
        await sleep(80);
        expect(stored(field)).toBe(before(field));
        expect(shown(view, field)).toBe(before(field));
        view.unmount();

        const third = reopen();
        await waitShown(third, field, draft(field));
        await waitStored(field, draft(field));
      },
    );

    it("本文：中央を閉じて読み直す間に失敗が決まった下書きは移さず、次の開き直しで戻す", async () => {
      const first = await openDetail();
      let settle!: () => void;
      h.saveGate = new Promise<void>((resolve) => (settle = resolve));
      h.failBody = true;
      await edit(first, "content");
      first.unmount();
      await waitFor(() => expect(h.attempts).toBe(1), { timeout: 8_000 });
      const view = reopen();
      await waitShown(view, "content", "start.");
      let finishRead!: () => void;
      h.readGate = new Promise<void>((resolve) => (finishRead = resolve));
      // 中央が読んでから閉じた：詳細欄は読み直すまで書かない。
      const claim = claimCenterBody("snippet", SNIPPET_ID);
      act(() => claim.takeOver());
      act(() => claim.release());

      const toasts = h.toasts.length;
      await act(async () => settle());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      h.failBody = false;
      await sleep(80);
      expect(shown(view, "content")).toBe("start.");
      h.readGate = null;
      await act(async () => finishRead());
      await sleep(80);
      expect(stored("content")).toBe("start.");
      view.unmount();

      const third = reopen();
      await waitShown(third, "content", "start.[D]");
      await waitStored("content", "start.[D]");
    });

    it("帯で止まったまま閉じた欄の下書きを移した後は、元の AutoSave が残らない", async () => {
      const first = await openDetail();
      await type(detailEditor(first), "[D]");
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: { kind: "snippet", id: SNIPPET_ID },
          sceneId: SNIPPET_ID,
          domain: "snippet",
          opType: "snippet.update",
          entityId: SNIPPET_ID,
        }),
      );
      first.unmount();
      await sleep(50);

      const view = reopen();
      await waitShown(view, "content", "start.[D]");
      await act(async () => {
        fireEvent.click(button(view, "keep")!);
      });
      await waitStored("content", "start.[D]");

      // 元の欄が何も持たないまま止まっていると、全 flush（終了と切替）が失敗する。
      await act(async () => flushAllAutoSaves());
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    });

    it.each(table)(
      "%s：戻した欄を外した後に保存先が変わると書かず、知らせは既存の日本語の文",
      async (_name, field) => {
        await leaveFailedDraft(field);
        setFailing([field], true);
        let toasts = h.toasts.length;
        const view = reopen();
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        toasts = h.toasts.length;
        view.unmount();
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);
        changeOutside(field, "outside.");
        h.toasts.length = 0;

        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });

        expect(stored(field)).toBe("outside.");
        expect(h.toasts).toContain(i18next.t("snippets.store.editConflict"));
        expect(h.toasts.join()).not.toContain("changed since");
        // 下書きは残り、開き直すと欄に出て帯で選べる。
        const third = reopen();
        await waitShown(third, field, draft(field));
        await waitFor(() => expect(button(third, "keep")).not.toBeNull());
      },
    );
  },
);

describe("断片の帯の「DB から再読み込み」と下書き", { timeout: 35_000 }, () => {
  const key = { kind: "snippet", id: SNIPPET_ID } as const;

  async function holdReload() {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    let release!: () => void;
    h.readGate = new Promise<void>((resolve) => (release = resolve));
    h.onReadGate = started;
    act(() => useExternalWriteStore.getState().bumpReloadNonce(key));
    await entered;
    return release;
  }

  it("HEAD 比較：本文を打ってから外で書き、閉じて全保存すると版で拒否し復元できる", async () => {
    const detail = await openDetail();
    await type(detailEditor(detail), "[D]");
    h.row = { ...h.row!, content: html("外の本文"), version: 1 };
    detail.unmount();
    await act(async () => {
      await expect(
        flushAllAutoSaves({ preexistingDraft: true }),
      ).rejects.toThrow();
    });
    expect(savedText()).toBe("外の本文");
    expect(h.bases).toContain(0);
    const again = render(<Detail snippet={h.row as unknown as Snippet} />);
    await waitEditor(() => detailEditor(again), "start.[D]");
  });

  it.each(["入力なし", "読み直し前の下書き", "読み直し中の入力"])(
    "寿命：%sで閉じても、保存と下書きの復旧ができる",
    async (edit) => {
      const detail = await openDetail();
      if (edit === "読み直し前の下書き")
        await type(detailEditor(detail), "[D]");
      h.row = { ...h.row!, content: html("外の本文"), version: 1 };
      const release = await holdReload();
      h.readGate = null;
      try {
        if (edit === "読み直し中の入力")
          await type(detailEditor(detail), "[D]");
        detail.unmount();
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        if (edit === "入力なし") {
          await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
          expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
          expect(h.attempts).toBe(0);
          return;
        }
        await act(async () => {
          await expect(
            flushAllAutoSaves({ preexistingDraft: true }),
          ).rejects.toThrow();
        });
        expect(savedText()).toBe("外の本文");
        if (edit === "読み直し中の入力") {
          expect(h.bases.length).toBeGreaterThan(0);
          expect(new Set(h.bases)).toEqual(new Set([0]));
        } else {
          expect(h.attempts).toBe(0);
        }

        const again = render(<Detail snippet={h.row as unknown as Snippet} />);
        await waitEditor(() => detailEditor(again), "start.[D]");
        const keep = await again.findByTestId("external-edit-keep");
        await act(async () => {
          fireEvent.click(keep);
        });
        await waitFor(() => expect(savedText()).toBe("start.[D]"));
        expect(again.queryByTestId("external-edit-conflict")).toBeNull();
        await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
        expect(h.bases.at(-1)).toBe(1);
      } finally {
        h.readGate = null;
        h.onReadGate = null;
        await act(async () => release());
      }
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it.each([false, true])(
    "寿命：読み直しを待たず、別の断片を保存できる（再利用=%s）",
    async (reuse) => {
      const detail = await openDetail();
      h.row = { ...h.row!, content: html("外の本文"), version: 1 };
      const release = await holdReload();
      const next = {
        ...h.row,
        id: "next-snippet",
        title: "次の断片",
        content: html("次の本文"),
        version: 0,
      } as unknown as Snippet;
      let readAgain = false;
      h.onReadGate = () => {
        readAgain = true;
      };
      try {
        h.row = { ...next };
        await act(async () => {
          useSnippetStore.setState({ entries: [next], selectedSnippet: next });
          detail.rerender(
            <Detail key={reuse ? undefined : next.id} snippet={next} />,
          );
        });
        h.readGate = null;
        await waitEditor(() => detailEditor(detail), "次の本文");
        await type(detailEditor(detail), "[N]");
        await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
      } finally {
        h.readGate = null;
        h.onReadGate = null;
        await act(async () => release());
      }
      expect(detailEditor(detail).state.doc.textContent).toBe("次の本文[N]");
      expect(savedText()).toBe("次の本文[N]");
      expect(readAgain).toBe(false);
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it("寿命：2 回目の読みが終わる前に打つと、どちらの応答でも下書きが残る", async () => {
    const detail = await openDetail();
    h.row = { ...h.row!, content: html("1 回目"), version: 1 };
    const first = await holdReload();
    h.row = { ...h.row!, content: html("2 回目"), version: 2 };
    const second = await holdReload();
    try {
      h.readGate = null;
      await type(detailEditor(detail), "[D]");
      await act(async () => second());
      expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
    } finally {
      h.readGate = null;
      h.onReadGate = null;
      await act(async () => {
        first();
        second();
      });
    }
    expect(detailEditor(detail).state.doc.textContent).toBe("start.[D]");
    expect(savedText()).toBe("2 回目");
    fireEvent.click(detail.getByTestId("external-edit-reload"));
    await waitEditor(() => detailEditor(detail), "2 回目");
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  });

  it("読み直し中に始めた題の変換を取り消すと、外の本文が帯なしで当たる", async () => {
    const detail = await openDetail();
    const title = detail.getByTestId("snippet-detail-title");
    h.row = { ...h.row!, content: html("外の本文"), version: 1 };
    const release = await holdReload();
    fireEvent.compositionStart(title);
    fireEvent(
      title,
      Object.assign(createEvent.compositionEnd(title), { data: "" }),
    );
    h.readGate = null;
    await act(async () => release());
    expect(detailEditor(detail).state.doc.textContent).toBe("外の本文");
    expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
    expect((title as HTMLInputElement).value).toBe("same snippet");
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
    expect(h.attempts).toBe(0);
  });

  it("応答後に変換を取り消し、空の下書きを保持しても外の値を上書きしない", async () => {
    const detail = await openDetail();
    const title = detail.getByTestId(
      "snippet-detail-title",
    ) as HTMLInputElement;
    const outside = {
      ...h.row!,
      title: "外の題",
      content: html("外の本文"),
      version: 1,
    };
    h.row = outside;
    const release = await holdReload();
    fireEvent.compositionStart(title);
    h.readGate = null;
    await act(async () => release());
    fireEvent(
      title,
      Object.assign(createEvent.compositionEnd(title), { data: "" }),
    );
    expect(detailEditor(detail).state.doc.textContent).toBe("start.");
    expect(useExternalWriteStore.getState().conflicts).toMatchObject([
      { documentKey: detailDraftKey(key) },
    ]);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    expect(h.attempts).toBe(0);

    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
    expect(h.attempts).toBe(0);
    expect(h.row).toEqual(outside);
    expect.soft(title.value).toBe("外の題");
    expect.soft(detailEditor(detail).state.doc.textContent).toBe("外の本文");

    await type(detailEditor(detail), "＋打鍵");
    await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
    expect(h.bases).toEqual([1]);
    expect(h.row).toMatchObject({ title: "外の題", version: 2 });
    expect(savedText()).toBe("外の本文＋打鍵");
  });

  it.each([
    { scenario: "自動再読み込み中の本文", edit: "content" },
    { scenario: "自動再読み込み中の題の変換開始", edit: "composition" },
    {
      scenario: "自動再読み込み前から続き、読みの途中で確定した変換",
      edit: "compositionEnd",
    },
    {
      scenario: "自動再読み込み中に入力なし（中央のライブ同期のみ）",
      edit: "none",
    },
    { scenario: "帯からの再読み込み中の題", edit: "title" },
  ])("$scenario", async ({ edit }) => {
    const detail = await openDetail();
    const editor = detailEditor(detail);
    const title = detail.getByTestId(
      "snippet-detail-title",
    ) as HTMLInputElement;
    const key = { kind: "snippet", id: SNIPPET_ID } as const;
    const draftKey = detailDraftKey(key);
    h.row = { ...h.row!, content: html("外の本文"), version: 1 };
    let release!: () => void;
    let readStarted = false;
    h.readGate = new Promise<void>((resolve) => (release = resolve));
    h.onReadGate = () => {
      readStarted = true;
    };
    try {
      if (edit === "compositionEnd") fireEvent.compositionStart(title);
      if (edit === "title") {
        act(() => {
          useExternalWriteStore.getState().pushConflict({
            documentKey: draftKey,
            sceneId: SNIPPET_ID,
            domain: "snippet",
            opType: "snippet.update",
            entityId: SNIPPET_ID,
          });
        });
        await act(async () => {
          fireEvent.click(detail.getByTestId("external-edit-reload"));
        });
      } else {
        act(() => useExternalWriteStore.getState().bumpReloadNonce(key));
      }
      await waitFor(() => expect(readStarted).toBe(true));

      if (edit === "content") {
        await type(editor, "[D]");
        act(() => {
          useSnippetStore.setState({ entries: [h.row as unknown as Snippet] });
          announcePersistedBinding(key, createEditorInstanceId("peer"), {
            kind: "snippet",
            id: SNIPPET_ID,
            loadedVersion: 1,
          });
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 2_200));
        });
      }
      if (edit === "title") {
        fireEvent.change(title, { target: { value: "読込中の題" } });
      }
      if (edit === "composition") fireEvent.compositionStart(title);
      if (edit === "compositionEnd") {
        // happy-dom のイベント生成では data が落ちる。
        fireEvent(
          title,
          Object.assign(createEvent.compositionEnd(title), { data: "確定" }),
        );
      }
      if (edit === "none") {
        act(() => {
          useSceneContentStore.getState().setLiveContent(
            key,
            {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "中央の本文" }],
                },
              ],
            },
            0,
          );
        });
        await waitFor(() =>
          expect(editor.state.doc.textContent).toBe("中央の本文"),
        );
      }
    } finally {
      h.readGate = null;
      h.onReadGate = null;
      await act(async () => release());
    }

    expect(savedText()).toBe("外の本文");
    expect(h.attempts).toBe(0);
    if (edit === "none") {
      expect(editor.state.doc.textContent).toBe("外の本文");
      expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
      return;
    }
    expect(editor.state.doc.textContent).toBe(
      edit === "content" ? "start.[D]" : "start.",
    );
    expect(title.value).toBe(edit === "title" ? "読込中の題" : "same snippet");
    if (edit === "content" || edit === "title") {
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    }
    expect(detail.queryByTestId("external-edit-conflict")).not.toBeNull();
    expect(useExternalWriteStore.getState().conflicts).toMatchObject([
      { documentKey: draftKey },
    ]);
    if (edit === "content" || edit === "title") {
      expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
      h.row = {
        ...h.row!,
        title: "次の外の題",
        content: html("次の外の本文"),
        version: 2,
      };
      act(() => {
        expect(
          notifySameRendererDocumentWrite(key, {
            domain: "snippet",
            opType: "snippet.update",
          }),
        ).toBe("conflict");
      });
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        { documentKey: draftKey },
        { documentKey: key },
      ]);
      expect(title.value).toBe(
        edit === "title" ? "読込中の題" : "same snippet",
      );
      expect(editor.state.doc.textContent).toBe(
        edit === "content" ? "start.[D]" : "start.",
      );
    }
  });

  it("読みに失敗しても下書きは残り、欄を開き直すと戻る", async () => {
    const detail = await openDetail();
    await type(detailEditor(detail), "[D]");
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: { kind: "snippet", id: SNIPPET_ID },
        sceneId: SNIPPET_ID,
        domain: "snippet",
        opType: "update",
        entityId: SNIPPET_ID,
      });
    });
    h.failRead = true;
    const toasts = h.toasts.length;
    await act(async () => {
      fireEvent.click(
        detail.container.querySelector(
          '[data-testid="external-edit-reload"]',
        ) as HTMLButtonElement,
      );
    });
    // 読みの失敗の通知まで待つ（失敗の経路を通ったことの確認）。
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
    h.failRead = false;
    // 共有の帯が中央の側で消えても、詳細欄の帯が残る。
    act(() => {
      useExternalWriteStore
        .getState()
        .shiftConflict({ kind: "snippet", id: SNIPPET_ID });
    });
    expect(
      detail.container.querySelector('[data-testid="external-edit-conflict"]'),
    ).not.toBeNull();
    expect(detailEditor(detail).state.doc.textContent).toBe("start.[D]");
    detail.unmount();
    const again = render(<Detail snippet={h.row as unknown as Snippet} />);
    await waitFor(() =>
      expect(detailEditor(again).state.doc.textContent).toBe("start.[D]"),
    );
  });
});
