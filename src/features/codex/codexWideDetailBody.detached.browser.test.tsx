/**
 * 別の窓（panel-codex）の Codex パネルも、広い表示では中央だけが本文を持つ。
 * 主な順と、ほかの窓が編集権を持つ時だけを見る（細かい順は main の窓の試験）。
 *
 * 実物：CodexManagementPanel、EditorPane、詳細欄、store、api、編集権の reducer。
 * 偽物：native の IPC（版の一致だけを見る）と、窓の判定、一覧側の報告 2 つ。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { isSummaryEditorDom } from "./components/summaryField.testSupport";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: null as null | Record<string, unknown>,
  saves: [] as { content?: string; ok: boolean }[],
}));

vi.mock(
  "@/features/layout/multiwindow/panelWindow",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getPanelWindowTarget: () => "codex",
    isPanelWindow: () => true,
  }),
);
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
vi.mock("./CodexCandidatesReport", () => ({
  CodexCandidatesReport: () => null,
}));
vi.mock("./CodexIntegrityReport", () => ({
  CodexIntegrityReport: () => null,
}));

import { CodexManagementPanel } from "./CodexManagementPanel";
import {
  CURRENT_WINDOW_ID,
  __resetCodexEditLockForTest,
  applyRemoteLockEvent,
} from "./multiwindow/codexEditLockStore";
import { useCodexStore } from "./codexStore";
import type { CodexEntry } from "./api";
import { codexEntries } from "@/db/schema";
import { useProjectStore } from "@/features/project/projectStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "@/features/editor/editorSaveRegistry";

const PROJECT_ID = "project-1";
const WIDE = 1400;
const NARROW = 800;
const SAVED = { timeout: 15_000 };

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
        payload?: { content?: string; baseVersion?: number };
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        const columns = Object.entries(getTableColumns(codexEntries));
        if (
          /from "codex_entries"/.test(sql) &&
          columns.every(([, column]) => sql.includes(`"${column.name}"`))
        ) {
          const row: Record<string, unknown> = {};
          for (const [key, column] of columns) {
            row[column.name] = key in h.row! ? h.row![key] : null;
          }
          return { ok: true, value: { rows: [row] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 1 } };
      }
      if (cmd === "codex_update") {
        const { content, baseVersion } = args!.payload!;
        const version = Number(h.row!.version);
        const ok = Number(baseVersion) === version;
        h.saves.push({
          ...(content !== undefined ? { content: textOf(content) } : {}),
          ok,
        });
        if (!ok) return { ok: false, error: "version conflict" };
        h.row = {
          ...h.row,
          ...(content !== undefined ? { content } : {}),
          version: version + 1,
        };
        return {
          ok: true,
          value: {
            entityId: h.row.id,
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

async function setup(width: number) {
  expect(CURRENT_WINDOW_ID).toBe("panel-codex");
  counter += 1;
  const stamp = "2026-01-01T00:00:00.000Z";
  const row = {
    id: `codex-detached-${counter}`,
    projectId: PROJECT_ID,
    type: "character",
    name: "N",
    summary: "",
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
  h.editors.length = 0;
  h.saves.length = 0;
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/detached.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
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
  const ready = async (
    where: () => TiptapEditor | undefined,
    expected: string,
    editable = true,
  ) => {
    await waitFor(() => {
      expect(where()?.state.doc.textContent).toBe(expected);
      expect(where()!.isEditable).toBe(editable);
      expect(where()!.view.dom.getClientRects().length).toBeGreaterThan(0);
    }, SAVED);
    await sleep(100);
  };
  const typeAtEnd = async (editor: TiptapEditor, text: string) => {
    await userEvent.click(editor.view.dom);
    act(() => {
      editor.commands.focus("end");
    });
    await userEvent.keyboard(text);
  };

  return {
    view,
    id: row.id,
    central,
    detail,
    detailVisible,
    resize,
    ready,
    typeAtEnd,
  };
}

afterEach(async () => {
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  __resetCodexEditLockForTest();
  useCodexStore.setState({ entries: [], selectedEntry: null });
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

const T = 40_000;

describe("別の窓の Codex パネル", () => {
  it(
    "ほかの窓が編集権を持つ間は読むだけのまま往復し、離した後は読み直した本文に続けて書ける",
    async () => {
      const s = await setup(NARROW);
      await s.ready(s.detail, "start.");
      const other = {
        entryId: s.id,
        windowId: "main",
        // 先に取った側が持つ。
        ts: Date.now() - 1000,
      };
      act(() => applyRemoteLockEvent({ type: "acquire", ...other }));
      await s.ready(s.detail, "start.", false);
      expect(s.view.getByTestId("codex-edit-lock-banner")).toBeVisible();

      s.resize(WIDE);
      await s.ready(s.central, "start.", false);
      expect(s.detailVisible()).toBe(false);
      expect(
        s.view.getAllByTestId("codex-edit-lock-banner").length,
      ).toBeGreaterThan(0);

      // 相手の窓が本文を保存する。
      h.row = { ...h.row, content: doc("start.(main)"), version: 1 };
      act(() =>
        applyRemoteLockEvent({ type: "heartbeat", ...other, ts: Date.now() }),
      );
      s.resize(NARROW);
      await s.ready(s.detail, "start.(main)", false);
      expect(h.saves).toEqual([]);

      act(() =>
        applyRemoteLockEvent({ type: "release", ...other, ts: Date.now() }),
      );
      await s.ready(s.detail, "start.(main)");
      await s.typeAtEnd(s.detail()!, "(D1)");
      await waitFor(() => expect(dbText()).toBe("start.(main)(D1)"), SAVED);
      expect(h.saves.every((save) => save.ok)).toBe(true);
    },
    T,
  );

  it(
    "広い表示では中央だけが本文を持ち、またぐ時は保存と読み直しの順を守る",
    async () => {
      const s = await setup(NARROW);
      await s.ready(s.detail, "start.");
      const detail = s.detail()!;
      await s.typeAtEnd(detail, "(D1)");
      s.resize(WIDE);
      await s.ready(s.central, "start.(D1)");
      expect(s.detail()).toBe(detail);
      expect(s.detailVisible()).toBe(false);
      await s.typeAtEnd(s.central()!, "(T1)");
      act(() => {
        detail.commands.insertContentAt(
          detail.state.doc.content.size - 1,
          "(X)",
        );
      });
      s.resize(NARROW);
      await s.ready(s.detail, "start.(D1)(T1)");
      await s.typeAtEnd(s.detail()!, "(D2)");
      await waitFor(() => expect(dbText()).toBe("start.(D1)(T1)(D2)"), SAVED);
      expect(h.saves.every((save) => save.ok)).toBe(true);
      expect(h.saves.some((save) => save.content?.includes("(X)"))).toBe(false);
    },
    T,
  );
});
