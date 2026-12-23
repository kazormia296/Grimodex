/**
 * Codex パネルの広い表示（1200px 以上）で、同じ本文を中央と詳細欄の 2 か所から書かない。
 *
 * 実物：CodexManagementPanel、EditorPane、CodexDetailContent、DetailsTab、
 * CodexContentEditor、store、api、useAutoSave、ResizeObserver（実 Chromium の幅）。
 * 偽物：native の IPC（版の一致だけを見る）と、一覧側の報告 2 つ。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { cdp, userEvent } from "vitest/browser";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import { summaryDraftFromEditor } from "./components/summaryDraft";
import {
  focusSummaryEnd,
  isSummaryEditorDom,
  summaryText,
} from "./components/summaryField.testSupport";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { toast } from "sonner";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: null as null | Record<string, unknown>,
  other: null as null | Record<string, unknown>,
  /** Phase の試験だけが持つ Phase の行。 */
  phase: null as null | Record<string, unknown>,
  /** codex_update の記録。 */
  saves: [] as {
    entryId?: string;
    content?: string;
    summary?: string;
    ok: boolean;
  }[],
  /** true の間は本文の保存を失敗させる。 */
  failContent: false,
  /** true の間は項目の読込みを失敗させる。 */
  failRead: false,
  failPhaseRead: false,
  /** true の間は要約とメモの保存を失敗させる。 */
  failText: false,
  /** 設定すると要約とメモの保存の応答を待たせる。 */
  holdText: null as null | Promise<void>,
  /** 次の Phase の行の読込み 1 回だけを待たせる（行は要求の時点のもの）。 */
  holdPhaseReadOnce: null as null | Promise<void>,
  /** 設定すると、項目の読込みはこの古い行を返す。 */
  oldRead: null as null | Record<string, unknown>,
  /** 設定すると Phase の行の読込みの応答を待たせる。 */
  holdPhaseRead: null as null | Promise<void>,
  /** 設定すると本文の保存の応答を待たせる。 */
  hold: null as null | Promise<void>,
  seq: 0,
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

// 本文と関係のない一覧側の報告は出さない。
vi.mock("./CodexCandidatesReport", () => ({
  CodexCandidatesReport: () => null,
}));
vi.mock("./CodexIntegrityReport", () => ({
  CodexIntegrityReport: () => null,
}));

import { CodexManagementPanel } from "./CodexManagementPanel";
import { useCodexStore } from "./codexStore";
import {
  applyRemoteLockEvent,
  releaseLock,
} from "./multiwindow/codexEditLockStore";
import type { CodexEntry } from "./api";
import { codexEntries, codexEntryPhases } from "@/db/schema";
import { usePhaseStore } from "./phaseStore";
import { useTabStore } from "@/features/editor/tabStore";
import { isCenterBodyClaimed } from "@/features/editor/centerBodyClaims";
import { buildSceneTimeIndex } from "./context/sceneTimeIndex";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";
import { EditorPane } from "@/features/editor/EditorPane";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useFocusedContentEditorStore } from "@/store/focusedContentEditorStore";
import { processExternalEventsForTest } from "@/features/concurrency/externalWriteFeed";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import i18n from "@/lib/i18n";

const PROJECT_ID = "project-1";
const WIDE = 1400;
const NARROW = 800;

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
const dbText = () => textOf(h.row!.content);
const dbSummary = () => summaryDisplay(h.row!.summary as string);
const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function installBridge() {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: {
          entryId: string;
          content?: string;
          summary?: string;
          baseVersion?: number;
        };
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        const columns = Object.entries(getTableColumns(codexEntries));
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: PROJECT_ID }] } };
        }
        // 全列を読む問い合わせにだけ行を返す（値は列の順で対応する）。
        if (
          /from "codex_entries"/.test(sql) &&
          columns.every(([, column]) => sql.includes(`"${column.name}"`)) &&
          h.row
        ) {
          if (h.failRead) return { ok: false, error: "read failed" };
          const row: Record<string, unknown> = {};
          const source =
            h.other && args?.params?.includes(h.other.id)
              ? h.other
              : (h.oldRead ?? h.row);
          for (const [key, column] of columns) {
            row[column.name] = key in source ? source[key] : null;
          }
          return { ok: true, value: { rows: [row] } };
        }
        const phaseColumns = Object.entries(getTableColumns(codexEntryPhases));
        // 応答を待たせても、行は要求の時点のものを返す。
        const phaseAtRequest = h.phase;
        if (/from "codex_entry_phases"/.test(sql)) {
          const once = h.holdPhaseReadOnce;
          h.holdPhaseReadOnce = null;
          if (once) await once;
          if (h.holdPhaseRead) await h.holdPhaseRead;
        }
        if (/from "codex_entry_phases"/.test(sql) && phaseAtRequest) {
          if (h.failPhaseRead) return { ok: false, error: "read failed" };
          const row: Record<string, unknown> = {};
          for (const [key, column] of phaseColumns) {
            row[column.name] = phaseAtRequest[key] ?? null;
          }
          return { ok: true, value: { rows: [row] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (
        cmd === "codex_mutate" &&
        (args?.payload as { operation?: string }).operation ===
          "phase.update" &&
        h.phase
      ) {
        const { contentOverride, summaryOverride, baseVersion } = args!
          .payload as {
          contentOverride?: string;
          summaryOverride?: string;
          baseVersion?: number;
        };
        if (contentOverride !== undefined && h.hold) await h.hold;
        const version = Number(h.phase.version);
        const ok = Number(baseVersion) === version;
        h.saves.push({
          ...(contentOverride !== undefined
            ? { content: textOf(contentOverride) }
            : {}),
          ...(summaryOverride !== undefined
            ? { summary: summaryOverride }
            : {}),
          ok,
        });
        if (!ok) return { ok: false, error: "version conflict" };
        h.phase = {
          ...h.phase,
          ...(contentOverride !== undefined ? { contentOverride } : {}),
          ...(summaryOverride !== undefined ? { summaryOverride } : {}),
          version: version + 1,
        };
        return { ok: true, value: null };
      }
      if (cmd === "timelapse_append_batch") {
        h.seq += 1;
        return { ok: true, value: { tailSequence: h.seq } };
      }
      if (cmd === "codex_update") {
        const { entryId, content, summary, baseVersion } = args!.payload!;
        const extra = args!.payload as {
          notes?: string;
          name?: string;
          contextMode?: string;
          readings?: string;
        };
        if (content !== undefined && h.hold) await h.hold;
        if (
          (summary !== undefined || extra.notes !== undefined) &&
          h.holdText
        ) {
          await h.holdText;
        }
        const target = h.other && h.other.id === entryId ? "other" : "row";
        const current = h[target]!;
        const version = Number(current.version);
        const failed =
          (content !== undefined && h.failContent) ||
          ((summary !== undefined || extra.notes !== undefined) && h.failText);
        const ok =
          entryId === current.id && !failed && Number(baseVersion) === version;
        h.saves.push({
          ...(content !== undefined ? { content: textOf(content) } : {}),
          ...(summary !== undefined ? { entryId, summary } : {}),
          ok,
        });
        if (!ok) {
          return {
            ok: false,
            error: failed
              ? "disk I/O error"
              : `version conflict: expected ${baseVersion} but database has ${version}`,
          };
        }
        h[target] = {
          ...current,
          ...(content !== undefined ? { content } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(extra.notes !== undefined ? { notes: extra.notes } : {}),
          ...(extra.name !== undefined ? { name: extra.name } : {}),
          ...(extra.readings !== undefined ? { readings: extra.readings } : {}),
          ...(extra.contextMode !== undefined
            ? { contextMode: extra.contextMode }
            : {}),
          version: version + 1,
        };
        return {
          ok: true,
          value: {
            entityId: entryId,
            version: version + 1,
            changeEventUid: `ev-${version}`,
            maintenanceTransactionId: `tx-${version}`,
            undoJournalId: `undo-${version}`,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

let counter = 0;

async function setup(
  width: number,
  options: { phase?: boolean; summary?: string } = {},
) {
  counter += 1;
  const stamp = "2026-01-01T00:00:00.000Z";
  const row = {
    id: `codex-wide-${counter}`,
    projectId: PROJECT_ID,
    type: "character",
    name: "N",
    summary: options.summary ?? "",
    content: doc("start."),
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    parentId: null,
    version: 0,
    createdAt: stamp,
    updatedAt: stamp,
  };
  h.row = row;
  h.other = null;
  h.editors.length = 0;
  h.saves.length = 0;
  h.failContent = false;
  h.failRead = false;
  h.failPhaseRead = false;
  h.failText = false;
  h.holdText = null;
  h.holdPhaseRead = null;
  h.holdPhaseReadOnce = null;
  h.oldRead = null;
  h.hold = null;
  h.phase = options.phase
    ? {
        id: `phase-${counter}`,
        entryId: row.id,
        anchorNodeId: "scene-1",
        label: "P",
        summaryOverride: null,
        contentOverride: doc("phase."),
        contextModeOverride: null,
        createdAt: stamp,
        updatedAt: stamp,
        version: 0,
      }
    : null;
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/wide.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({
    activeSceneId: options.phase ? "scene-1" : undefined,
  });
  if (h.phase) {
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        {
          id: "scene-1",
          projectId: PROJECT_ID,
          parentId: null,
          nodeType: "scene",
          sortOrder: "a0",
        } as unknown as TreeNodeData,
      ]),
      phasesByEntry: { [row.id]: [h.phase as never] },
    });
  }
  useCodexStore.setState({
    entries: [row as unknown as CodexEntry],
    selectedEntry: row as unknown as CodexEntry,
  });

  const view = render(
    <div data-testid="host" style={{ width, height: 700, display: "flex" }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <CodexManagementPanel />
      </div>
    </div>,
  );
  const host = view.getByTestId("host");
  const editors = () =>
    (h.editors as TiptapEditor[]).filter(
      (e) => !e.isDestroyed && e.view.dom.isConnected,
    );
  const inDetail = (e: TiptapEditor) =>
    !!e.view.dom.closest('[data-testid="codex-detail-panel"]');
  const detail = () =>
    editors().find((e) => inDetail(e) && !isSummaryEditorDom(e.view.dom));
  const central = () => editors().find((e) => !inDetail(e));
  const detailVisible = () =>
    !!detail() && detail()!.view.dom.getClientRects().length > 0;
  const resize = (next: number) => {
    act(() => {
      host.style.width = `${next}px`;
    });
  };
  const centralReady = async (expected: string) => {
    await waitFor(
      () => {
        expect(central()?.isEditable).toBe(true);
        expect(central()!.state.doc.textContent).toBe(expected);
      },
      { timeout: 10_000 },
    );
    await sleep(100);
  };
  const detailReady = async (expected: string) => {
    await waitFor(
      () => {
        expect(detailVisible()).toBe(true);
        expect(detail()!.state.doc.textContent).toBe(expected);
      },
      { timeout: 10_000 },
    );
  };
  const typeAtEnd = async (editor: TiptapEditor, text: string) => {
    await userEvent.click(editor.view.dom);
    act(() => {
      editor.commands.focus("end");
    });
    await userEvent.keyboard(text);
  };
  /** 画面から打てない欄への、プログラムからの本文の変更。 */
  const insertInto = (editor: TiptapEditor, text: string) => {
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
    });
  };
  const contentSaves = () => h.saves.filter((s) => s.content !== undefined);

  return {
    view,
    id: row.id,
    central,
    detail,
    detailVisible,
    resize,
    centralReady,
    detailReady,
    typeAtEnd,
    insertInto,
    contentSaves,
  };
}

afterEach(async () => {
  // 途中で落ちた試験の spy を、次の試験へ持ち越さない。
  vi.restoreAllMocks();
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.setState({ conflicts: [] });
  useCodexStore.setState({ entries: [], selectedEntry: null });
  useTabStore.setState({
    tabs: [],
    activeTabId: null,
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
  });
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({ activeSceneId: undefined });
  useFocusedContentEditorStore.getState().setCurrent(null, null);
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

const T = 40_000;
/** 自動保存（本文は 2 秒）を待つ上限。 */
const SAVED = { timeout: 15_000 };

describe("概要欄でのキー操作と変換", () => {
  type Send = (method: string, params: object) => Promise<unknown>;
  const send: Send = (method, params) =>
    (cdp() as unknown as { send: Send }).send(method, params);
  const compose = (text: string) =>
    send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const ai = {
    source: "ai",
    timestamp: "12:00",
    model: "123",
    chatMessageId: "msg",
    traceId: "trace",
    toolName: "tool",
    toolVersion: "1.0",
    manualOverride: false,
    originalLength: 3,
  };
  const text = (text: string, attrs?: object) => ({
    type: "text",
    text,
    ...(attrs && { marks: [{ type: "authorship", attrs }] }),
  });
  const line = (...content: object[]) =>
    JSON.stringify({ type: "doc", content: [{ type: "paragraph", content }] });
  const initial = line(text("甲乙丙", ai));
  const edited = line(text("甲", ai), text("字"), text("乙丙", ai));
  const saves = () =>
    h.saves.flatMap((s) => (s.summary === undefined ? [] : [s.summary]));
  async function open(summary = initial, width = NARROW) {
    const s = await setup(width, { summary });
    if (width === WIDE) await s.centralReady("start.");
    else await s.detailReady("start.");
    const field = () => s.view.getByTestId("codex-detail-summary");
    const editor = (field() as HTMLElement & { editor: TiptapEditor }).editor;
    const select = (from: number, to = from) => {
      editor.commands.setTextSelection({ from, to });
      editor.view.focus();
    };
    select(2);
    await sleep(50);
    return { ...s, field, editor, select };
  }
  it(
    "Esc を消費せず Tab で移り、矢印と Delete は一覧に渡さない",
    async () => {
      const s = await open();
      const keydown = vi.fn();
      s.field().addEventListener("keydown", keydown, { once: true });
      await userEvent.keyboard("{Escape}");
      expect(keydown).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ key: "Escape", defaultPrevented: false }),
      );
      await userEvent.keyboard("{ArrowUp}{ArrowDown}{Delete}");
      expect(useCodexStore.getState().selectedEntry?.id).toBe(s.id);
      expect(s.view.queryByRole("alertdialog")).toBeNull();
      await userEvent.tab();
      expect(document.activeElement).not.toBe(s.field());
      expect(document.activeElement).not.toBe(document.body);
    },
    T,
  );
  it.each([
    "再読込",
    "中央を閉じる",
    "読み取り専用",
    "別の項目",
    "書き切り",
    "確定",
    "焦点を移す",
    "自動保存",
  ])(
    "変換中の文字に出典を付けずに残す（%s）",
    async (mode) => {
      const plain = mode === "確定" || mode === "焦点を移す";
      const s = await open(
        plain ? doc("甲乙丙") : initial,
        mode === "中央を閉じる" ? WIDE : NARROW,
      );
      await compose("字");
      await sleep(80);
      expect(s.editor.view.composing).toBe(true);
      const expected = plain ? doc("甲字乙丙") : edited;
      if (mode === "再読込") {
        h.row = { ...h.row, summary: "外", version: 1 };
        act(() =>
          useExternalWriteStore
            .getState()
            .bumpReloadNonce({ kind: "codex", id: s.id, phaseId: null }),
        );
        await waitFor(() =>
          expect(s.view.getByTestId("external-edit-conflict")).toBeVisible(),
        );
        expect(summaryText(s.field())).toBe("甲字乙丙");
        expect(saves()).toEqual([]);
        return;
      }
      if (mode === "中央を閉じる") {
        s.resize(NARROW);
        await s.detailReady("start.");
      }
      if (mode === "読み取り専用") {
        act(() => {
          releaseLock(s.id);
          applyRemoteLockEvent({
            type: "acquire",
            entryId: s.id,
            windowId: "panel-codex",
            ts: Date.now(),
          });
        });
        expect(s.field()).toBeInstanceOf(HTMLTextAreaElement);
      }
      if (mode === "別の項目") {
        const other = {
          ...h.row,
          id: "other",
          name: "別項目",
          content: doc("本文"),
          summary: line(text("別", ai)),
        } as CodexEntry;
        h.other = { ...other };
        act(() =>
          useCodexStore.setState({
            entries: [h.row as CodexEntry, other],
            selectedEntry: other,
          }),
        );
        await s.detailReady("本文");
        await sleep(1300);
        expect(h.saves).toEqual([
          { entryId: s.id, summary: expected, ok: true },
        ]);
        expect(h.row).toMatchObject({
          id: s.id,
          summary: expected,
          version: 1,
        });
        expect(h.other).toEqual(other);
        expect(
          summaryDraftFromEditor(
            (
              s.field() as HTMLElement & { editor: TiptapEditor }
            ).editor.getJSON(),
          ),
        ).toBe(other.summary);
        return;
      }
      if (mode === "書き切り")
        await act(async () => {
          await flushAllAutoSaves();
        });
      if (mode === "焦点を移す")
        s.view.getByTestId("codex-detail-name").focus();
      if (mode === "自動保存") {
        await sleep(1300);
        expect(saves()).toEqual([expected]);
      }
      if (mode === "確定" || mode === "自動保存")
        await send("Input.insertText", { text: "字" });
      await sleep(1300);
      expect(saves().length).toBeGreaterThan(0);
      for (const value of saves()) expect(value).toBe(expected);
      expect(h.row!.summary).toBe(expected);
      expect(summaryText(s.field())).toBe("甲字乙丙");
    },
    T,
  );
  it(
    "無印から AI にまたがる再変換の確定後も欄と保存の出典が一致する",
    async () => {
      const s = await open(line(text("甲"), text("乙丁", ai)));
      s.select(1, 3);
      await compose("甲丙");
      await sleep(80);
      expect(s.editor.view.composing).toBe(true);
      await send("Input.insertText", { text: "甲丙" });
      await sleep(1300);
      const expected = line(text("甲丙"), text("丁", ai));
      expect(summaryDraftFromEditor(s.editor.getJSON())).toBe(expected);
      expect(saves()).toEqual([expected]);
      s.select(4);
      await userEvent.keyboard("x");
      await act(async () => flushAllAutoSaves());
      expect(saves()).toEqual([
        expected,
        line(text("甲丙"), text("丁", ai), text("x")),
      ]);
    },
    T,
  );
  it.each(["挿入を取消", "再変換を取消", "区間をまたいで取消", "同じ文で確定"])(
    "変換終了後の出典まで保存する（%s）",
    async (mode) => {
      const multi = mode === "区間をまたいで取消";
      const other = { ...ai, source: "unknown" };
      const original = multi
        ? line(text("甲乙", ai), text("丙丁", other))
        : initial;
      const s = await open(original);
      const insert = mode === "挿入を取消";
      const commit = mode === "同じ文で確定";
      const restored = insert ? "" : multi ? "乙丙" : "乙";
      s.select(2, 2 + restored.length);
      await compose(commit ? "乙" : "候補");
      await sleep(80);
      expect(s.editor.view.composing).toBe(true);
      if (commit) await send("Input.insertText", { text: "乙" });
      else {
        const keydown = vi.fn();
        s.field().addEventListener("keydown", keydown, { once: true });
        await userEvent.keyboard("{Escape}");
        expect(keydown).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ key: "Escape", isTrusted: true }),
        );
        // CDP の変換には OS の IME がいない。Esc で終了しなければ、IME の応答だけを補う。
        if (s.editor.view.composing) {
          await compose(restored);
          if (!insert) {
            await sleep(50);
            s.field().dispatchEvent(
              new CompositionEvent("compositionend", {
                bubbles: true,
                data: "",
              }),
            );
          }
        }
      }
      await sleep(1300);
      const expected = commit
        ? line(text("甲", ai), text("乙"), text("丙", ai))
        : multi
          ? line(text("甲", ai), text("乙丙"), text("丁", other))
          : original;
      expect(summaryDraftFromEditor(s.editor.getJSON())).toBe(expected);
      expect(saves().at(-1)).toBe(expected);
    },
    T,
  );
});

describe("広い表示と中央の Codex タブ", () => {
  it.each([
    { title: "左の前面", group: 0, background: false },
    { title: "右の前面", group: 1, background: false },
    { title: "右の裏", group: 1, background: true },
  ] as const)(
    "$title に同じ項目のタブがあると本文欄を案内に替える",
    async ({ group, background }) => {
      const s = await setup(1200);
      await s.centralReady("start.");
      expect(s.view.queryByTestId("codex-wide-in-center-notice")).toBeNull();

      act(() => {
        const tabs = useTabStore.getState();
        tabs.openCodexTab(s.id);
        if (group === 1) tabs.moveTabBetweenGroups(s.id, 0, 1);
        if (background) tabs.openInSecondaryGroup("other");
      });

      expect(s.view.getByTestId("codex-wide-in-center-notice")).toBeVisible();
      expect(s.view.getByTestId("codex-wide-bring-to-front")).toBeVisible();
      expect(s.central()).toBeUndefined();
      expect(s.detailVisible()).toBe(false);
      expect(isCenterBodyClaimed("codex", s.id)).toBe(false);
    },
    T,
  );

  it.each([
    ["左", 0],
    ["右", 1],
  ] as const)(
    "%s の裏にあるタブを前に出してもタブは一つのまま",
    async (_side, group) => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      act(() => {
        const tabs = useTabStore.getState();
        tabs.openCodexTab(s.id, "__base__");
        if (group === 0) {
          tabs.openPinned("other");
        } else {
          tabs.moveTabBetweenGroups(s.id, 0, 1);
          tabs.openInSecondaryGroup("other");
        }
        tabs.setActiveGroup(group === 0 ? 1 : 0);
      });

      await userEvent.click(s.view.getByTestId("codex-wide-bring-to-front"));

      const {
        activeTabId,
        secondaryActiveTabId,
        activeGroupIndex,
        tabs,
        secondaryTabs,
      } = useTabStore.getState();
      expect(activeGroupIndex).toBe(group);
      expect(group === 0 ? activeTabId : secondaryActiveTabId).toBe(s.id);
      expect(
        [...tabs, ...secondaryTabs].filter((tab) => tab.nodeId === s.id),
      ).toEqual([
        expect.objectContaining({
          contentType: "codex",
          overridePhaseId: "__base__",
        }),
      ]);
    },
    T,
  );

  it(
    "中央のタブを閉じても保存と claim の解除を待ってから本文欄を戻す",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      const wideBody = () =>
        s.view.container.querySelector("[data-editor-target-document-id]");
      const tab = render(
        <div style={{ width: 600, height: 500 }}>
          <CentralTab />
        </div>,
      );
      act(() => useTabStore.getState().openCodexTab(s.id));
      expect(wideBody()).toBeNull();
      await s.centralReady("start.");

      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      try {
        await s.typeAtEnd(s.central()!, "(T1)");
        expect(s.contentSaves()).toEqual([]);
        await act(async () => useTabStore.getState().closeTab(s.id));
        expect(useTabStore.getState().tabs).toEqual([]);
        expect(
          tab.container.querySelector("[data-editor-target-document-id]"),
        ).toBeNull();
        expect(isCenterBodyClaimed("codex", s.id)).toBe(true);
        expect(s.view.getByTestId("codex-wide-in-center-notice")).toBeVisible();
        expect(s.view.getByTestId("codex-wide-bring-to-front")).toBeDisabled();
        expect(wideBody()).toBeNull();
        expect(dbText()).toBe("start.");
      } finally {
        h.hold = null;
        release();
      }

      await s.centralReady("start.(T1)");
      expect(isCenterBodyClaimed("codex", s.id)).toBe(false);
      expect(s.view.queryByTestId("codex-wide-in-center-notice")).toBeNull();
      expect(wideBody()).toBeInTheDocument();
      expect(dbText()).toBe("start.(T1)");
    },
    T,
  );

  it(
    "広い本文欄の未保存の入力は、中央のタブを開くと表示され DB にも保存される",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      const wideEditor = s.central()!;
      await s.typeAtEnd(wideEditor, "(W1)");
      expect(wideEditor.state.doc.textContent).toBe("start.(W1)");
      expect(s.contentSaves()).toEqual([]);

      const tab = render(
        <div style={{ width: 600, height: 500 }}>
          <CentralTab />
        </div>,
      );
      act(() => useTabStore.getState().openCodexTab(s.id));
      expect(s.view.getByTestId("codex-wide-in-center-notice")).toBeVisible();
      expect(wideEditor.view.dom.isConnected).toBe(false);

      await s.centralReady("start.(W1)");
      expect(tab.container.contains(s.central()!.view.dom)).toBe(true);
      expect(dbText()).toBe("start.(W1)");
      expect(s.contentSaves()).toEqual([{ content: "start.(W1)", ok: true }]);
    },
    T,
  );

  it(
    "広い本文欄の保存が遅れていても、中央のタブは保存の後の文を出し、古い文を書き戻さない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(W2)");
      expect(s.contentSaves()).toEqual([]);

      // 広い本文欄が外れる時の保存を、DB に届く前で止める。
      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      const tab = render(
        <div style={{ width: 600, height: 500 }}>
          <CentralTab />
        </div>,
      );
      try {
        act(() => useTabStore.getState().openCodexTab(s.id));
        expect(s.view.getByTestId("codex-wide-in-center-notice")).toBeVisible();
        // 保存が届く前の DB は古いまま。タブはその間に書かない。
        await sleep(500);
        expect(dbText()).toBe("start.");
        expect(s.contentSaves()).toEqual([]);
      } finally {
        h.hold = null;
        release();
      }

      await s.centralReady("start.(W2)");
      expect(tab.container.contains(s.central()!.view.dom)).toBe(true);
      expect(dbText()).toBe("start.(W2)");
      expect(s.contentSaves()).toEqual([{ content: "start.(W2)", ok: true }]);
    },
    T,
  );
});

describe("Codex パネルの広い表示の詳細欄の本文欄", () => {
  it(
    "広い表示では本文欄だけが見えず、ほかの要素は残る",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await waitFor(() => expect(s.detail()).toBeDefined());
      expect(s.detailVisible()).toBe(false);
      const panel = s.view.getByTestId("codex-detail-panel");
      const openButton = [...panel.querySelectorAll("button")].find((b) =>
        /エディタで開く|Open in editor/i.test(b.textContent ?? ""),
      );
      expect(openButton?.getClientRects().length).toBeGreaterThan(0);
    },
    T,
  );

  it(
    "中央で打った後に詳細欄の本文が変わっても、中央の文が残り、詳細欄は保存しない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await waitFor(() => expect(s.detail()).toBeDefined());
      await s.typeAtEnd(s.central()!, "(T1)");
      // 中央の写しが詳細欄に届く前に、詳細欄の本文を変える（下調べの順）。
      s.insertInto(s.detail()!, "(D1)");
      await sleep(2800);
      await waitFor(() => expect(dbText()).toContain("(T1)"), SAVED);
      await s.typeAtEnd(s.central()!, "(T9)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)(T9)"), SAVED);
      expect(s.contentSaves().every((save) => save.ok)).toBe(true);
      expect(s.contentSaves().some((x) => x.content!.includes("(D1)"))).toBe(
        false,
      );
    },
    T,
  );

  it(
    "隠している間は、詳細欄の本文の変更も focus も、保存と挿入先に出ない。閉じても出ない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await waitFor(() => expect(s.detail()).toBeDefined());
      const detail = s.detail()!;
      act(() => {
        detail.view.dom.dispatchEvent(new FocusEvent("focus"));
      });
      expect(useFocusedContentEditorStore.getState().current).toBeNull();
      s.insertInto(detail, "(D1)");
      await sleep(2800);
      expect(s.contentSaves()).toEqual([]);
      s.insertInto(s.detail()!, "(D2)");
      s.view.unmount();
      await sleep(300);
      expect(s.contentSaves()).toEqual([]);
      expect(dbText()).toBe("start.");
    },
    T,
  );

  it(
    "狭い表示で挿入先だった詳細欄は、広い表示になると挿入先から外れる",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await userEvent.click(s.detail()!.view.dom);
      expect(useFocusedContentEditorStore.getState().current?.id).toBe(s.id);
      s.resize(WIDE);
      await s.centralReady("start.");
      expect(useFocusedContentEditorStore.getState().current).toBeNull();
    },
    T,
  );

  it(
    "狭い表示から広くすると、詳細欄の未保存を保存してから中央が読む。詳細欄は作り直さない",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      const before = s.detail()!;
      await s.typeAtEnd(before, "(D1)");
      expect(s.contentSaves()).toEqual([]);
      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      s.resize(WIDE);
      await sleep(400);
      // 保存が終わるまで中央は無い。
      expect(s.central()).toBeUndefined();
      h.hold = null;
      release();
      await s.centralReady("start.(D1)");
      expect(s.detail()).toBe(before);
      expect(s.detailVisible()).toBe(false);
      expect(dbText()).toBe("start.(D1)");
    },
    T,
  );

  it(
    "中央に未保存の本文がある間に、詳細欄の要約が保存されても、中央の本文は保存される",
    async () => {
      // 中央の自動保存を 8 秒にして、要約の自動保存（1 秒）が必ず先に届くようにする
      // （負荷で入力が遅れても、順が入れ替わらない）。
      const key = "editor.autoSaveDelay";
      const before = useSettingsStore.getState().cache[key];
      useSettingsStore.setState((state) => ({
        cache: { ...state.cache, [key]: "8000" },
      }));
      try {
        const s = await setup(WIDE);
        await s.centralReady("start.");
        await s.typeAtEnd(s.central()!, "(T1)");
        await typeBaseSummary(s, "S1");
        // 要約の保存が先に届いて版が進み、中央はまだ保存していない。
        await waitFor(() => expect(dbSummary()).toBe("S1"), SAVED);
        expect(s.contentSaves()).toEqual([]);
        // 版を引き継いだ中央は、その後の保存が拒まれず、打った文が残る。
        await waitFor(() => expect(dbText()).toBe("start.(T1)"), {
          timeout: 20_000,
        });
        await sleep(2500);
        expect(dbSummary()).toBe("S1");
        expect(dbText()).toBe("start.(T1)");
        expect(s.contentSaves().every((save) => save.ok)).toBe(true);
      } finally {
        useSettingsStore.setState((state) => {
          const cache = { ...state.cache };
          if (before === undefined) delete cache[key];
          else cache[key] = before;
          return { cache };
        });
      }
    },
    T,
  );

  it(
    "要約の未保存も、中央が出る前に保存する",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await typeBaseSummary(s, "S1");
      s.resize(WIDE);
      await waitFor(() => expect(s.central()).toBeDefined(), {
        interval: 10,
      });
      expect(dbSummary()).toBe("S1");
    },
    T,
  );

  it(
    "広くする時の保存が失敗すると狭い表示のままで、次に保存できたら広くなる",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await s.typeAtEnd(s.detail()!, "(D1)");
      h.failContent = true;
      s.resize(WIDE);
      await waitFor(() => {
        expect(s.contentSaves().some((save) => !save.ok)).toBe(true);
        expect(s.detailVisible()).toBe(true);
      }, SAVED);
      expect(s.central()).toBeUndefined();
      expect(s.detail()!.state.doc.textContent).toBe("start.(D1)");
      h.failContent = false;
      await s.typeAtEnd(s.detail()!, "(D2)");
      await s.centralReady("start.(D1)(D2)");
      expect(dbText()).toBe("start.(D1)(D2)");
    },
    T,
  );

  it(
    "広い表示から狭くすると、詳細欄は中央の保存の後の本文を出し、続きを保存できる",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(T1)");
      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      await sleep(400);
      // 中央の保存が終わるまで、本文欄は見せない。
      expect(s.central()).toBeUndefined();
      expect(s.detailVisible()).toBe(false);
      h.hold = null;
      release();
      await s.detailReady("start.(T1)");
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)(D1)"), SAVED);
      expect(s.contentSaves().every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "詳細欄が別の tab にある間に中央が直した本文も、狭くした後の詳細欄に出る",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      await userEvent.click(s.view.getByTestId("detail-tab-details"));
      s.resize(NARROW);
      await s.detailReady("start.(T1)");
    },
    T,
  );

  it(
    "狭くした後の要約欄は DB を出し、古い下書きを新しい版で書かない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      // 詳細欄が知らないうちに、要約と版が進んだ。
      h.row = { ...h.row, summary: "external", version: 1 };
      s.resize(NARROW);
      await s.detailReady("start.");
      expect(summaryText(s.view.getByTestId("codex-detail-summary"))).toBe(
        "external",
      );
    },
    T,
  );

  it(
    "中央の保存が失敗したまま狭くすると、詳細欄は DB の本文を出す",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      h.failContent = true;
      await s.typeAtEnd(s.central()!, "(T1)");
      await sleep(200);
      s.resize(NARROW);
      await s.detailReady("start.");
      h.failContent = false;
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(dbText()).toBe("start.(D1)"), SAVED);
    },
    T,
  );

  it(
    "中央の保存が失敗したまま狭くした後に打っても、中央が保存した文は消えない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      // 詳細欄が別の tab にある間は、中央の写しを受けない。
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      h.failContent = true;
      await s.typeAtEnd(s.central()!, "(T2)");
      await userEvent.click(s.view.getByTestId("detail-tab-details"));
      await sleep(200);
      s.resize(NARROW);
      await waitFor(() => expect(s.detailVisible()).toBe(true), SAVED);
      h.failContent = false;
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(dbText()).toContain("(D1)"), SAVED);
      expect(dbText()).toContain("(T1)");
    },
    T,
  );

  it.each(["幅の往復", "再読込"])(
    "狭くした時の読み直しが失敗したら書けないままにし、%sでやり直す",
    async (retry) => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      // 詳細欄が別の tab にある間は、中央の写しを受けない。
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      await userEvent.click(s.view.getByTestId("detail-tab-details"));
      await waitFor(() => expect(s.detail()).toBeDefined());
      const toastError = vi.spyOn(toast, "error");
      h.failRead = true;
      s.resize(NARROW);
      await sleep(800);
      h.failRead = false;
      expect(s.detailVisible()).toBe(false);
      // 本文欄が無言で消えないこと。
      expect(toastError).toHaveBeenCalledWith(
        i18next.t("codex.store.loadFailed"),
      );
      toastError.mockRestore();
      s.insertInto(s.detail()!, "(D1)");
      await sleep(2800);
      expect(dbText()).toBe("start.(T1)");
      if (retry === "幅の往復") {
        s.resize(WIDE);
        await s.centralReady("start.(T1)");
        s.resize(NARROW);
      } else {
        act(() => {
          useExternalWriteStore.getState().bumpReloadNonce({
            kind: "codex",
            id: s.id,
            phaseId: null,
          });
        });
      }
      await s.detailReady("start.(T1)");
      await s.typeAtEnd(s.detail()!, "(D2)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)(D2)"), SAVED);
    },
    T,
  );

  // phaseStore は読込みの例外を握るので、失敗は検出されない。欄は手元の行を出す。
  it.each(["外部の変更なし", "外部の変更あり"])(
    "Phase の行の読み直しが失敗すると手元の行を出す（%s）",
    async (external) => {
      const s = await setup(WIDE, { phase: true });
      await s.centralReady("phase.");
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(
        () => expect(textOf(h.phase!.contentOverride)).toBe("phase.(T1)"),
        SAVED,
      );
      await userEvent.click(s.view.getByTestId("detail-tab-details"));
      if (external === "外部の変更あり") {
        h.phase = {
          ...h.phase,
          contentOverride: doc("external"),
          version: Number(h.phase!.version) + 1,
        };
      }
      const toastError = vi.spyOn(toast, "error");
      h.failPhaseRead = true;
      s.resize(NARROW);
      // 通知は出ず、中央がこのアプリで保存した本文が書ける状態で出る。
      await s.detailReady("phase.(T1)");
      expect(toastError).not.toHaveBeenCalled();
      h.failPhaseRead = false;
      // 送った保存の数と版を、入力の前に控える。
      const sentBefore = h.saves.length;
      const versionBefore = h.phase!.version;
      await s.typeAtEnd(s.detail()!, "(D1)");
      if (external === "外部の変更なし") {
        await waitFor(
          () => expect(textOf(h.phase!.contentOverride)).toBe("phase.(T1)(D1)"),
          SAVED,
        );
        expect(h.saves.every((save) => save.ok)).toBe(true);
      } else {
        // 手元の版は古い。送る前の読み直しで版の差が見つかり、保存は送らず、
        // 外部の本文は残る。toast と、詳細欄の下書きの衝突（帯）が出る。
        await waitFor(() => expect(toastError).toHaveBeenCalled(), SAVED);
        await waitFor(
          () =>
            expect(
              s.view.container.querySelector(
                '[data-testid="external-edit-conflict"]',
              ),
            ).not.toBeNull(),
          SAVED,
        );
        expect(
          useExternalWriteStore
            .getState()
            .conflicts.map((conflict) => conflict.documentKey),
        ).toContainEqual(
          expect.objectContaining({
            kind: "codex",
            phaseId: h.phase!.id,
            draftOnly: true,
          }),
        );
        await sleep(3000);
        // 衝突の中では、打った本文を送らない。送信数と版は入力の前と同じ。
        expect(h.saves.length).toBe(sentBefore);
        expect(h.phase!.version).toBe(versionBefore);
        expect(textOf(h.phase!.contentOverride)).toBe("external");
      }
      toastError.mockRestore();
    },
    T,
  );

  it(
    "狭と広を往復して打っても、版の拒否が無く両方の文が残る",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await s.typeAtEnd(s.detail()!, "(D1)");
      s.resize(WIDE);
      await s.centralReady("start.(D1)");
      await s.typeAtEnd(s.central()!, "(T1)");
      s.resize(NARROW);
      await s.detailReady("start.(D1)(T1)");
      await s.typeAtEnd(s.detail()!, "(D2)");
      s.resize(WIDE);
      await s.centralReady("start.(D1)(T1)(D2)");
      await s.typeAtEnd(s.central()!, "(T2)");
      s.resize(NARROW);
      await s.detailReady("start.(D1)(T1)(D2)(T2)");
      await s.typeAtEnd(s.detail()!, "(D3)");
      await waitFor(
        () => expect(dbText()).toBe("start.(D1)(T1)(D2)(T2)(D3)"),
        SAVED,
      );
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "読み直しの途中に要約の保存が着地しても、版と要約を古い読み取りに戻さない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      let release!: () => void;
      h.holdPhaseRead = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      // 項目の行は読み終え、Phase の行の読込みを待っている間に要約を保存する。
      await sleep(300);
      await typeBaseSummary(s, "S1");
      await waitFor(() => expect(dbSummary()).toBe("S1"), SAVED);
      await sleep(200);
      expect(s.detailVisible()).toBe(false);
      h.holdPhaseRead = null;
      release();
      await s.detailReady("start.");
      expect(summaryText(s.view.getByTestId("codex-detail-summary"))).toBe(
        "S1",
      );
      await typeBaseSummary(s, "S2");
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => {
        expect(dbSummary()).toBe("S1S2");
        expect(dbText()).toBe("start.(D1)");
      }, SAVED);
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it.each(["base", "Phase"])(
    "外部の書込みで版がずれた %s でも、詳細欄の「自分の版を残す」で中央の文が保存される",
    async (kind) => {
      const phase = kind === "Phase";
      const s = await setup(WIDE, { phase });
      const initial = phase ? "phase." : "start.";
      await s.centralReady(initial);
      await s.typeAtEnd(s.central()!, "(T1)");
      const stored = () =>
        phase ? textOf(h.phase!.contentOverride) : dbText();
      // 中央が未保存のうちに、外部が本文と版を進める。
      expect(stored()).toBe(initial);
      await act(async () => {
        if (phase) {
          h.phase = {
            ...h.phase,
            contentOverride: doc("external"),
            version: 5,
          };
          notifySameRendererDocumentWrite(
            { kind: "codex", id: s.id, phaseId: h.phase.id as string },
            { domain: "codex", opType: "phase.update" },
          );
        } else {
          // 項目の変更では使わないが、登録が無いと受け口が動かない。
          registerExternalWriteProjectors({
            reloadForeshadows: async () => {},
            bumpChronicleRevision: () => {},
            reloadPlotThreads: async () => {},
            reloadLabels: async () => {},
            reloadProjects: async () => {},
          });
          h.row = { ...h.row, content: doc("external"), version: 5 };
          await processExternalEventsForTest(
            [
              {
                id: 1,
                projectId: PROJECT_ID,
                sequence: 1,
                sessionId: "external",
                domain: "codex",
                sceneId: null,
                entityType: "codex_entry",
                entityId: s.id,
                opType: "entry.update",
                payload: "{}",
              } as never,
            ],
            PROJECT_ID,
          );
        }
      });
      const panel = s.view.getByTestId("codex-detail-panel");
      const keep = await waitFor(() => {
        const button = panel.querySelector<HTMLElement>(
          '[data-testid="external-edit-keep"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });
      await sleep(2500);
      expect(stored()).toBe("external");
      await userEvent.click(keep);
      await waitFor(() => expect(stored()).toBe(`${initial}(T1)`), SAVED);
      await s.typeAtEnd(s.central()!, "(T2)");
      await waitFor(() => expect(stored()).toBe(`${initial}(T1)(T2)`), SAVED);
      expect(s.contentSaves().every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "区画の幅は狭い表示で 40/60、広い表示で 22/50/28 のまま往復する",
    async () => {
      const s = await setup(NARROW);
      const shares = () => {
        // 中央の editor の中の区画は数えない。
        const widths = [
          ...s.view.container.querySelectorAll(
            '[data-testid="codex-management-panel"] > [data-group] > [data-panel]',
          ),
        ].map((panel) => panel.getBoundingClientRect().width);
        const total = widths.reduce((sum, width) => sum + width, 0);
        return widths.map((width) => Math.round((width / total) * 100));
      };
      await waitFor(() => expect(shares()).toEqual([40, 60]));
      for (let round = 0; round < 2; round += 1) {
        s.resize(WIDE);
        await waitFor(() => expect(shares()).toEqual([22, 50, 28]), SAVED);
        s.resize(NARROW);
        await waitFor(() => expect(shares()).toEqual([40, 60]), SAVED);
      }
    },
    T,
  );

  it(
    "詳細欄の「自分の版を残す」は、広い表示では本文を書かず、中央の文が保存される",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(T1)");
      act(() => {
        useExternalWriteStore.setState({
          conflicts: [
            {
              sceneId: s.id,
              documentKey: { kind: "codex", id: s.id, phaseId: null },
            } as never,
          ],
        });
      });
      const panel = s.view.getByTestId("codex-detail-panel");
      const keep = await waitFor(() => {
        const button = panel.querySelector<HTMLElement>(
          '[data-testid="external-edit-keep"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });
      // 詳細欄が写しを受けていない状態でも、本文を書かないことを見る。
      s.insertInto(s.detail()!, "(D1)");
      const before = s.contentSaves().length;
      await userEvent.click(keep);
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      await sleep(2500);
      const after = s.contentSaves().slice(before);
      expect(after.some((x) => x.content!.includes("(D1)"))).toBe(false);
      expect(after.every((x) => x.ok)).toBe(true);
      expect(dbText()).toBe("start.(T1)");
    },
    T,
  );

  it(
    "Phase の本文も、広くする前に保存し、狭くした後は中央の保存後の本文を出す",
    async () => {
      const s = await setup(NARROW, { phase: true });
      await s.detailReady("phase.");
      await s.typeAtEnd(s.detail()!, "(D1)");
      s.resize(WIDE);
      await s.centralReady("phase.(D1)");
      expect(s.detailVisible()).toBe(false);
      await s.typeAtEnd(s.central()!, "(T1)");
      s.insertInto(s.detail()!, "(D2)");
      await sleep(2800);
      await waitFor(
        () => expect(textOf(h.phase!.contentOverride)).toBe("phase.(D1)(T1)"),
        SAVED,
      );
      await s.typeAtEnd(s.central()!, "(T2)");
      s.resize(NARROW);
      await s.detailReady("phase.(D1)(T1)(T2)");
      await s.typeAtEnd(s.detail()!, "(D3)");
      await waitFor(
        () =>
          expect(textOf(h.phase!.contentOverride)).toBe(
            "phase.(D1)(T1)(T2)(D3)",
          ),
        SAVED,
      );
      expect(s.contentSaves().every((save) => save.ok)).toBe(true);
      expect(dbText()).toBe("start.");
    },
    T,
  );

  it(
    "中央の保存を待つ間（広→狭）も、詳細欄は本文を書かない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(T1)");
      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      await sleep(300);
      s.insertInto(s.detail()!, "(D1)");
      await sleep(2500);
      h.hold = null;
      release();
      await s.detailReady("start.(T1)");
      await sleep(500);
      expect(s.contentSaves().some((x) => x.content!.includes("(D1)"))).toBe(
        false,
      );
      expect(dbText()).toBe("start.(T1)");
    },
    T,
  );

  it(
    "狭くした時に詳細欄の要約が未保存なら、下書きを残して本文だけ読み直す",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      await typeBaseSummary(s, "S1");
      s.resize(NARROW);
      await s.detailReady("start.(T1)");
      expect(summaryText(s.view.getByTestId("codex-detail-summary"))).toBe(
        "S1",
      );
      await waitFor(() => expect(dbSummary()).toBe("S1"), SAVED);
      // 版を進めない側の後も、本文を保存できる。
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)(D1)"), SAVED);
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "中央と要約がどちらも未保存で狭くしても、版の拒否が無く両方残る",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await s.typeAtEnd(s.central()!, "(T1)");
      await typeBaseSummary(s, "S1");
      s.resize(NARROW);
      await s.detailReady("start.(T1)");
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => {
        expect(dbText()).toBe("start.(T1)(D1)");
        expect(dbSummary()).toBe("S1");
      }, SAVED);
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "Phase の本文を別の tab へ移る時の保存中に広くしても、中央はその後に読む",
    async () => {
      const s = await setup(NARROW, { phase: true });
      await s.detailReady("phase.");
      await s.typeAtEnd(s.detail()!, "(D1)");
      let release!: () => void;
      h.hold = new Promise<void>((resolve) => (release = resolve));
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      s.resize(WIDE);
      await sleep(500);
      expect(s.central()).toBeUndefined();
      h.hold = null;
      release();
      await s.centralReady("phase.(D1)");
    },
    T,
  );

  it(
    "別の tab へ移った欄の保存が失敗したままでも、後で広くできる",
    async () => {
      const s = await setup(NARROW, { phase: true });
      await s.detailReady("phase.");
      await s.typeAtEnd(s.detail()!, "(D1)");
      act(() => {
        useExternalWriteStore.setState({
          conflicts: [
            {
              sceneId: s.id,
              documentKey: {
                kind: "codex",
                id: s.id,
                phaseId: h.phase!.id,
              },
            } as never,
          ],
        });
      });
      await sleep(100);
      // 保留した下書きを持つ欄が外れる（unmount の保存は失敗する）。
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await sleep(100);
      act(() => {
        useExternalWriteStore.setState({ conflicts: [] });
      });
      s.resize(WIDE);
      await s.centralReady("phase.");
    },
    T,
  );

  it(
    "Phase の「自分の版を残す」を詳細欄で選ぶと、要約と中央の本文の両方が保存される",
    async () => {
      const s = await setup(WIDE, { phase: true });
      await s.centralReady("phase.");
      await s.typeAtEnd(s.central()!, "(T1)");
      const panel = s.view.getByTestId("codex-detail-panel");
      await userEvent.type(
        s.view.getByPlaceholderText(
          i18n.t("codex.detail.phaseSummaryPlaceholder"),
        ),
        "S1",
      );
      act(() => {
        useExternalWriteStore.setState({
          conflicts: [
            {
              sceneId: s.id,
              documentKey: {
                kind: "codex",
                id: s.id,
                phaseId: h.phase!.id,
              },
            } as never,
          ],
        });
      });
      const keep = await waitFor(() => {
        const button = panel.querySelector<HTMLElement>(
          '[data-testid="external-edit-keep"]',
        );
        expect(button).not.toBeNull();
        return button!;
      });
      await userEvent.click(keep);
      await waitFor(() => {
        expect(textOf(h.phase!.contentOverride)).toBe("phase.(T1)");
        expect(h.phase!.summaryOverride).toBe("S1");
      }, SAVED);
      await sleep(1500);
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );
});

async function typeBaseSummary(
  s: Awaited<ReturnType<typeof setup>>,
  text: string,
) {
  focusSummaryEnd(s.view.getByTestId("codex-detail-summary"));
  await userEvent.keyboard(text);
}

describe("幅を切り替える直前に打った、遅れて保存する欄", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const field = (s: Setup, id: string) =>
    s.view.getByTestId(id) as HTMLTextAreaElement;
  const tab = (s: Setup, id: string) =>
    userEvent.click(s.view.getByTestId(`detail-tab-${id}`));
  const summaryState = (s: Setup) => ({
    screen: summaryText(field(s, "codex-detail-summary")),
    db: dbSummary(),
  });
  /** ほかの項目の、その場で保存する操作。着地すると未保存の印が消える。 */
  const changeContextMode = async (s: Setup) => {
    await tab(s, "tracking");
    await userEvent.selectOptions(
      s.view.getByTestId("context-mode-selector"),
      "suppress",
    );
    await waitFor(() => expect(h.row!.contextMode).toBe("suppress"), {
      interval: 10,
    });
  };
  const open = async (width: number) => {
    const s = await setup(width);
    if (width === WIDE) await s.centralReady("start.");
    else await s.detailReady("start.");
    return s;
  };
  const narrowed = async (s: Setup) => {
    s.resize(NARROW);
    await waitFor(() => expect(s.central()).toBeUndefined());
    await sleep(500);
  };
  const widened = async (s: Setup) => {
    s.resize(WIDE);
    await s.centralReady("start.");
  };

  it(
    "要約を打ってすぐ狭くしても、画面と DB に残る",
    async () => {
      const s = await open(WIDE);
      await typeBaseSummary(s, "S1");
      await narrowed(s);
      await sleep(2000);
      expect(summaryState(s)).toEqual({ screen: "S1", db: "S1" });
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it.each(["広→狭", "狭→広"])(
    "要約を打ち、ほかの項目を保存してすぐ%sにしても、要約が残る",
    async (direction) => {
      const s = await open(direction === "広→狭" ? WIDE : NARROW);
      await typeBaseSummary(s, "S1");
      await changeContextMode(s);
      await tab(s, "details");
      if (direction === "広→狭") await narrowed(s);
      else await widened(s);
      await sleep(2000);
      expect(summaryState(s)).toEqual({ screen: "S1", db: "S1" });
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "メモを打ち、ほかの項目を保存してすぐ狭くしても、メモが残る",
    async () => {
      const s = await open(WIDE);
      await tab(s, "research");
      await waitFor(() => expect(s.detail()).toBeDefined());
      await s.typeAtEnd(s.detail()!, "(M1)");
      await changeContextMode(s);
      await narrowed(s);
      await sleep(2500);
      await tab(s, "research");
      await waitFor(() => expect(s.detail()).toBeDefined());
      await sleep(300);
      expect({
        screen: s.detail()!.state.doc.textContent,
        db: String(h.row!.notes).includes("(M1)"),
      }).toEqual({ screen: "(M1)", db: true });
    },
    T,
  );

  it.each(["広い表示で打つ", "狭い表示で打って広くする"])(
    "要約の保存が失敗したまま狭くしても、打った要約は欄に残る（%s）",
    async (start) => {
      const wideFirst = start === "広い表示で打つ";
      const s = await open(wideFirst ? WIDE : NARROW);
      h.failText = true;
      await typeBaseSummary(s, "S1");
      await changeContextMode(s);
      await tab(s, "details");
      if (!wideFirst) await widened(s);
      await narrowed(s);
      await sleep(1500);
      expect(summaryState(s)).toEqual({ screen: "S1", db: "" });
      h.failText = false;
      await typeBaseSummary(s, "S2");
      await waitFor(() => expect(dbSummary()).toBe("S1S2"), SAVED);
    },
    T,
  );

  it(
    "読み直しの途中に打ち、ほかの項目を保存しても、打った要約は欄に残る",
    async () => {
      const s = await open(WIDE);
      let release!: () => void;
      h.holdPhaseRead = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      await sleep(300);
      // 項目の行は読み終えている。ここからの保存は読んだ行に無い。
      h.failText = true;
      await typeBaseSummary(s, "S1");
      await changeContextMode(s);
      await tab(s, "details");
      h.holdPhaseRead = null;
      release();
      await sleep(1500);
      expect(summaryState(s)).toEqual({ screen: "S1", db: "" });
    },
    T,
  );

  it(
    "読む前の保存が遅い間に要約を打ち、ほかの項目を変えても、要約が残る",
    async () => {
      const s = await open(WIDE);
      await tab(s, "research");
      await waitFor(() => expect(s.detail()).toBeDefined());
      await s.typeAtEnd(s.detail()!, "(M1)");
      await tab(s, "details");
      let release!: () => void;
      h.holdText = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      await sleep(200);
      // 要約の書き切りは済み、メモの保存を待っている間に打つ。ほかの項目の保存は
      // この後に並び、着地すると未保存の印が消える。
      await typeBaseSummary(s, "S1");
      await tab(s, "tracking");
      await userEvent.selectOptions(
        s.view.getByTestId("context-mode-selector"),
        "suppress",
      );
      await tab(s, "details");
      h.holdText = null;
      release();
      await sleep(2000);
      expect(summaryState(s)).toEqual({ screen: "S1", db: "S1" });
    },
    T,
  );

  it(
    "Phase の要約を打ってすぐ狭くしても、画面と DB に残る",
    async () => {
      const s = await setup(WIDE, { phase: true });
      await s.centralReady("phase.");
      const summary = () =>
        s.view.getByPlaceholderText(
          i18n.t("codex.detail.phaseSummaryPlaceholder"),
        ) as HTMLTextAreaElement;
      await userEvent.type(summary(), "P1");
      await narrowed(s);
      await sleep(2000);
      expect({
        screen: summary().value,
        db: h.phase!.summaryOverride,
      }).toEqual({ screen: "P1", db: "P1" });
    },
    T,
  );

  it(
    "確定前の名前は、またいでも欄に残り、確定するまで保存しない",
    async () => {
      const s = await open(WIDE);
      await userEvent.type(field(s, "codex-detail-name"), "{End}X");
      await narrowed(s);
      expect({
        name: field(s, "codex-detail-name").value,
        saved: h.row!.name,
      }).toEqual({ name: "NX", saved: "N" });
    },
    T,
  );
});

describe("読み直しと版の組", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const phaseSummary = (s: Setup) =>
    s.view.getByPlaceholderText(
      i18n.t("codex.detail.phaseSummaryPlaceholder"),
    ) as HTMLTextAreaElement;
  const input = (s: Setup, id: string) =>
    s.view.getByTestId(id) as HTMLInputElement;
  /** ほかの窓が Phase の要約を保存した。 */
  const peerWritesPhaseSummary = (value: string) => {
    h.phase = {
      ...h.phase,
      summaryOverride: value,
      version: Number(h.phase!.version) + 1,
    };
  };

  it.each(["base", "Phase"])(
    "読み直しの途中にエディタ領域のタブが %s の本文を保存しても、その文を消さない",
    async (kind) => {
      const phase = kind === "Phase";
      const s = await setup(WIDE, { phase });
      const initial = phase ? "phase." : "start.";
      const stored = () =>
        phase ? textOf(h.phase!.contentOverride) : dbText();
      await s.centralReady(initial);
      let release!: () => void;
      h.holdPhaseReadOnce = new Promise<void>((resolve) => (release = resolve));
      s.resize(NARROW);
      await sleep(400);
      // 読み直しの応答待ちに、タブを開いて打つ。
      const tabView = render(
        <div style={{ width: 600, height: 400 }}>
          <EditorPane
            nodeId={s.id}
            contentType="codex"
            groupIndex={1}
            onFocus={() => {}}
          />
        </div>,
      );
      const tabEditor = () =>
        (h.editors as TiptapEditor[]).find(
          (e) => !e.isDestroyed && tabView.container.contains(e.view.dom),
        );
      await waitFor(() => {
        expect(tabEditor()?.isEditable).toBe(true);
        expect(tabEditor()!.state.doc.textContent).toBe(initial);
      }, SAVED);
      await sleep(300);
      await s.typeAtEnd(tabEditor()!, "(T1)");
      await waitFor(() => expect(stored()).toBe(`${initial}(T1)`), SAVED);
      await sleep(300);
      release();
      // タブが開いている間、詳細欄の本文は見えて読むだけ。
      await waitFor(() => {
        expect(s.detailVisible()).toBe(true);
        expect(s.detail()!.isEditable).toBe(false);
      }, SAVED);
      tabView.unmount();
      await waitFor(() => {
        expect(s.detail()!.isEditable).toBe(true);
        expect(s.detail()!.state.doc.textContent).toBe(`${initial}(T1)`);
      }, SAVED);
      await sleep(500);
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(stored()).toContain("(D1)"), SAVED);
      expect(stored()).toBe(`${initial}(T1)(D1)`);
    },
    T,
  );

  it.each(["base", "Phase"])(
    "広い表示でエディタ領域のタブを開いたまま狭くすると %s の本文欄は読むだけで、閉じた後の入力はタブの文の上に保存する",
    async (kind) => {
      const phase = kind === "Phase";
      const s = await setup(WIDE, { phase });
      const initial = phase ? "phase." : "start.";
      const stored = () =>
        phase ? textOf(h.phase!.contentOverride) : dbText();
      await s.centralReady(initial);
      const tabView = render(
        <div style={{ width: 600, height: 400 }}>
          <EditorPane
            nodeId={s.id}
            contentType="codex"
            groupIndex={1}
            onFocus={() => {}}
          />
        </div>,
      );
      const tabEditor = () =>
        (h.editors as TiptapEditor[]).find(
          (e) => !e.isDestroyed && tabView.container.contains(e.view.dom),
        );
      await waitFor(() => {
        expect(tabEditor()?.isEditable).toBe(true);
        expect(tabEditor()!.state.doc.textContent).toBe(initial);
      }, SAVED);
      await sleep(300);
      s.resize(NARROW);
      await waitFor(() => {
        expect(s.detailVisible()).toBe(true);
        expect(s.detail()!.isEditable).toBe(false);
      }, SAVED);
      expect(
        s.view.getByTestId("codex-body-center-notice").getClientRects().length,
      ).toBeGreaterThan(0);
      expect(s.detail()!.state.doc.textContent).toBe(initial);
      await s.typeAtEnd(tabEditor()!, "(T1)");
      await waitFor(() => expect(stored()).toBe(`${initial}(T1)`), SAVED);
      await sleep(500);
      expect(s.detail()!.isEditable).toBe(false);
      expect(s.detail()!.state.doc.textContent).toBe(`${initial}(T1)`);
      tabView.unmount();
      await waitFor(() => {
        expect(s.detail()!.isEditable).toBe(true);
        expect(s.detail()!.state.doc.textContent).toBe(`${initial}(T1)`);
      }, SAVED);
      expect(s.view.queryByTestId("codex-body-center-notice")).toBeNull();
      await sleep(500);
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(stored()).toContain("(D1)"), SAVED);
      expect(stored()).toBe(`${initial}(T1)(D1)`);
    },
    T,
  );

  it(
    "手元より古い行しか読めない時は、当てずに読み直し失敗の扱いにする",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      const old = { ...h.row! };
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(T1)"), SAVED);
      const toastError = vi.spyOn(toast, "error");
      h.oldRead = old;
      s.resize(NARROW);
      await waitFor(
        () =>
          expect(toastError).toHaveBeenCalledWith(
            i18next.t("codex.store.loadFailed"),
          ),
        SAVED,
      );
      expect(s.detailVisible()).toBe(false);
      h.oldRead = null;
      s.resize(WIDE);
      await s.centralReady("start.(T1)");
      s.resize(NARROW);
      await s.detailReady("start.(T1)");
    },
    T,
  );

  it(
    "ほかの窓が直した Phase の要約は、狭くした後の欄に出て、続けて打っても消えない",
    async () => {
      const s = await setup(WIDE, { phase: true });
      await s.centralReady("phase.");
      peerWritesPhaseSummary("peer");
      s.resize(NARROW);
      await s.detailReady("phase.");
      await userEvent.type(phaseSummary(s), "{End}x");
      await sleep(2000);
      expect({
        screen: phaseSummary(s).value,
        db: h.phase!.summaryOverride,
      }).toEqual({ screen: "peerx", db: "peerx" });
    },
    T,
  );

  /** 広い表示で打った Phase の要約が版の衝突で止まった後、狭くする。 */
  const narrowWithRejectedPhaseSummary = async () => {
    const s = await setup(WIDE, { phase: true });
    await s.centralReady("phase.");
    peerWritesPhaseSummary("peer");
    await userEvent.type(phaseSummary(s), "S1");
    // 版の衝突は送る前の読み直しで見つかり、帯が出る。要約は送られず、相手の要約は残る。
    await waitFor(
      () =>
        expect(
          s.view.container.querySelector(
            '[data-testid="external-edit-conflict"]',
          ),
        ).not.toBeNull(),
      SAVED,
    );
    expect(h.saves).toEqual([]);
    expect(h.phase!.summaryOverride).toBe("peer");
    s.resize(NARROW);
    await s.detailReady("phase.");
    expect(phaseSummary(s).value).toBe("S1");
    return s;
  };

  it(
    "版の衝突で失敗した Phase の要約は、狭くした後の再試行でも相手の要約を上書きしない",
    async () => {
      const s = await narrowWithRejectedPhaseSummary();
      // タブの切替え（unmount の再試行）。
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await sleep(1500);
      expect(h.phase!.summaryOverride).toBe("peer");
    },
    T,
  );

  it(
    "失敗した Phase の要約が残る間は帯を出して本文を送らず、タブを移り直すと下書きが戻り、帯で選ぶと書ける",
    async () => {
      const s = await narrowWithRejectedPhaseSummary();
      // 要約が拒まれた時点で帯が出る。選ぶまで、打った本文は送らない。
      await waitFor(
        () =>
          expect(
            s.view.container.querySelector(
              '[data-testid="external-edit-conflict"]',
            ),
          ).not.toBeNull(),
        SAVED,
      );
      const sent = h.saves.length;
      await s.typeAtEnd(s.detail()!, "(D1)");
      await sleep(3000);
      expect(h.saves.length).toBe(sent);
      expect(textOf(h.phase!.contentOverride)).toBe("phase.");
      await userEvent.click(s.view.getByTestId("detail-tab-tracking"));
      await sleep(1500);
      await userEvent.click(s.view.getByTestId("detail-tab-details"));
      // 拒まれた下書きは欄に戻る（問 90）。保存先が変わっているので帯で選ぶ。
      await waitFor(() => expect(phaseSummary(s).value).toBe("S1"), SAVED);
      await s.detailReady("phase.(D1)");
      const reload = () =>
        s.view.container.querySelector<HTMLButtonElement>(
          '[data-testid="external-edit-reload"]',
        );
      await waitFor(() => expect(reload()).not.toBeNull(), SAVED);
      expect(h.phase!.summaryOverride).toBe("peer");
      expect(textOf(h.phase!.contentOverride)).toBe("phase.");
      await userEvent.click(reload()!);
      await waitFor(() => expect(phaseSummary(s).value).toBe("peer"), SAVED);
      await s.detailReady("phase.");
      await s.typeAtEnd(s.detail()!, "(D2)");
      await waitFor(
        () => expect(textOf(h.phase!.contentOverride)).toBe("phase.(D2)"),
        SAVED,
      );
      expect(h.phase!.summaryOverride).toBe("peer");
    },
    T,
  );

  it(
    "打ちかけの名前は、狭くしても残り、続きを打って確定できる",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await userEvent.type(input(s, "codex-detail-name"), "{End}X");
      s.resize(NARROW);
      await s.detailReady("start.");
      await sleep(300);
      expect(document.activeElement).toBe(input(s, "codex-detail-name"));
      await userEvent.keyboard("Y");
      await userEvent.tab();
      await sleep(1500);
      expect({
        screen: input(s, "codex-detail-name").value,
        db: h.row!.name,
      }).toEqual({ screen: "NXY", db: "NXY" });
    },
    T,
  );

  it(
    "打ちかけの名前の間にほかの書き手が行を直し、狭くしてから確定しても、相手の変更を上書きしない",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady("start.");
      await userEvent.type(input(s, "codex-detail-name"), "{End}X");
      // 詳細欄が知らないうちに、要約と版が進んだ。
      h.row = { ...h.row, summary: "external", version: 1 };
      const toastError = vi.spyOn(toast, "error");
      s.resize(NARROW);
      await s.detailReady("start.");
      await sleep(300);
      const typed = input(s, "codex-detail-name").value;
      expect(document.activeElement).toBe(input(s, "codex-detail-name"));
      await userEvent.tab();
      await sleep(1500);
      expect({
        typed,
        notified: toastError.mock.calls.some(
          ([message]) => message === i18next.t("codex.store.editConflict"),
        ),
        saves: h.saves,
        name: h.row!.name,
        summary: h.row!.summary,
        version: h.row!.version,
      }).toEqual({
        typed: "NX",
        notified: true,
        saves: [{ ok: false }],
        name: "N",
        summary: "external",
        version: 1,
      });
    },
    T,
  );

  it(
    "打ちかけの読みは、狭くしても残り、続きを打って確定できる",
    async () => {
      useSettingsStore.setState({ projectLanguage: "ja" });
      const s = await setup(WIDE);
      await s.centralReady("start.");
      const reading = () => input(s, "codex-hero-reading-input");
      await userEvent.type(reading(), "{End}あ");
      const typed = reading().value;
      s.resize(NARROW);
      await s.detailReady("start.");
      await sleep(300);
      await userEvent.keyboard("い");
      await userEvent.tab();
      await sleep(1500);
      expect({
        screen: reading().value,
        db: String(h.row!.readings).includes(`${typed}い`),
      }).toEqual({ screen: `${typed}い`, db: true });
    },
    T,
  );
});

describe("狭い表示の詳細欄と、同じ項目を開いた中央のタブ", () => {
  it(
    "中央を開く前に詳細欄を保存し、開いている間は本文欄に打てず、閉じると読み直して打てる",
    async () => {
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await waitFor(() => expect(s.detail()!.isEditable).toBe(true));
      await s.typeAtEnd(s.detail()!, "(D1)");
      expect(s.contentSaves()).toEqual([]);
      const tab = render(
        <div style={{ width: 600, height: 500 }}>
          <EditorPane
            nodeId={s.id}
            contentType="codex"
            groupIndex={0}
            onFocus={() => {}}
          />
        </div>,
      );
      await s.centralReady("start.(D1)");
      const notice = () => s.view.queryByTestId("codex-body-center-notice");
      expect(notice()!.getClientRects().length).toBeGreaterThan(0);
      expect(notice()!.textContent).toBe(
        i18next.t("codex.detail.bodyOpenInCentralEditor"),
      );
      expect(s.detailVisible()).toBe(true);
      const locked = s.detail()!;
      expect(locked.view.dom.getAttribute("contenteditable")).toBe("false");
      await userEvent.click(locked.view.dom);
      await userEvent.keyboard("(X)");
      expect(locked.state.doc.textContent).not.toContain("(X)");
      await s.typeAtEnd(s.central()!, "(T1)");
      await waitFor(() => expect(dbText()).toBe("start.(D1)(T1)"), SAVED);
      await s.typeAtEnd(s.central()!, "(T2)");
      tab.unmount();
      await waitFor(
        () => {
          expect(s.detail()!.isEditable).toBe(true);
          expect(s.detail()!.state.doc.textContent).toBe("start.(D1)(T1)(T2)");
        },
        { timeout: 10_000 },
      );
      expect(notice()).toBeNull();
      await s.typeAtEnd(s.detail()!, "(D2)");
      await waitFor(
        () => expect(dbText()).toBe("start.(D1)(T1)(T2)(D2)"),
        SAVED,
      );
      expect(s.contentSaves().every((save) => save.ok)).toBe(true);
    },
    T,
  );
});

/** SceneEditor と同じく、左の面の前面のタブがある時だけ中央を描く。 */
function CentralTab() {
  const nodeId = useTabStore((state) => state.activeTabId);
  return nodeId ? (
    <EditorPane
      nodeId={nodeId}
      contentType="codex"
      groupIndex={0}
      onFocus={() => {}}
    />
  ) : null;
}

describe("中央を開く前の詳細欄の保存に失敗した時", () => {
  it(
    "タブは開かず通知し、詳細欄にそのまま打てる",
    async () => {
      useTabStore.setState({ tabs: [], activeTabId: null });
      const s = await setup(NARROW);
      await s.detailReady("start.");
      await waitFor(() => expect(s.detail()!.isEditable).toBe(true));
      await s.typeAtEnd(s.detail()!, "(D1)");
      const errors = vi.spyOn(toast, "error");
      h.failContent = true;
      render(
        <div style={{ width: 600, height: 500 }}>
          <CentralTab />
        </div>,
      );
      act(() => useTabStore.getState().openCodexTab(s.id));
      await waitFor(
        () => expect(useTabStore.getState().tabs).toEqual([]),
        SAVED,
      );
      expect(
        errors.mock.calls.filter(
          ([message]) =>
            message === i18next.t("codex.detail.centerOpenSaveFailed"),
        ),
      ).toHaveLength(1);
      expect(s.detail()!.state.doc.textContent).toBe("start.(D1)");
      expect(s.detail()!.view.dom.getAttribute("contenteditable")).toBe("true");
      expect(s.view.queryByTestId("codex-body-center-notice")).toBeNull();
      h.failContent = false;
      await s.typeAtEnd(s.detail()!, "(D2)");
      await waitFor(() => expect(dbText()).toBe("start.(D1)(D2)"), SAVED);
    },
    T,
  );
});
