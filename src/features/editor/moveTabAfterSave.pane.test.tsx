// @vitest-environment happy-dom
// タブを面の間で移す時の守り（実際の pane と DB の境界を通す）。
import { paneMockState } from "./editorPaneMocks.testSupport";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import i18next from "i18next";
import { EditorPane } from "./EditorPane";
import { moveTabAfterSave } from "./moveTabAfterSave";
import { runAppCommand } from "@/features/commands/appCommandRegistry";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore, type TabEntry } from "./tabStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntry } from "@/features/codex/api";
import { useProjectStore } from "@/features/project/projectStore";
import { codexEntries } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";

const PROJECT_ID = "project-1";
type Row = Record<string, unknown>;
const h = Object.assign(paneMockState, {
  rows: new Map<string, Row>(),
  saves: [] as { body: string | null; ok: boolean }[],
  failBody: false,
  autoSaveDelay: 250,
  saveDelayMs: 0,
});
const pmDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const plainText = (raw: string) => {
  const walk = (node: { text?: string; content?: unknown[] }): string =>
    node.text ??
    (node.content ?? []).map((child) => walk(child as never)).join("");
  return walk(JSON.parse(raw));
};
const dbBody = (id: string) => plainText(h.rows.get(id)!.content as string);

function installBridge() {
  const columnsOf = (row: Row) =>
    Object.fromEntries(
      Object.entries(getTableColumns(codexEntries)).map(([key, column]) => [
        column.name,
        key in row ? row[key] : null,
      ]),
    );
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
        if (/^select "project_id" from "codex_entries"/.test(sql))
          return { ok: true, value: { rows: [{ project_id: PROJECT_ID }] } };
        if (!/from "codex_entries"/.test(sql))
          return { ok: true, value: { rows: [] } };
        const matched = [...h.rows.values()].filter((row) =>
          args?.params?.includes(row.id),
        );
        return {
          ok: true,
          value: {
            rows: (matched.length ? matched : [...h.rows.values()]).map(
              columnsOf,
            ),
          },
        };
      }
      if (cmd === "timelapse_append_batch")
        return { ok: true, value: { tailSequence: 1 } };
      if (cmd === "codex_update") {
        const payload = args!.payload!;
        if (h.saveDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, h.saveDelayMs));
        }
        const id = payload.entryId as string;
        const row = h.rows.get(id)!;
        const body =
          typeof payload.content === "string"
            ? plainText(payload.content)
            : null;
        const ok =
          !h.failBody && Number(payload.baseVersion) === Number(row.version);
        h.saves.push({ body, ok });
        if (!ok)
          return {
            ok: false,
            error: h.failBody ? "disk is full" : "version conflict",
          };
        const next: Row = { ...row, version: Number(row.version) + 1 };
        if (payload.content !== undefined) next.content = payload.content;
        h.rows.set(id, next);
        return {
          ok: true,
          value: {
            entityId: id,
            version: next.version,
            changeEventUid: `ev-${next.version}`,
            maintenanceTransactionId: `tx-${next.version}`,
            undoJournalId: `undo-${next.version}`,
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

let count = 0;
function seed() {
  const ids = [`codex-a-${++count}`, `codex-b-${count}`, `codex-c-${count}`];
  h.editors.length = 0;
  h.titles.length = 0;
  h.toasts.length = 0;
  h.toastIds.length = 0;
  h.saves.length = 0;
  h.failBody = false;
  const row = (id: string, content: string): Row => ({
    id,
    projectId: PROJECT_ID,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    type: "character",
    name: id,
    summary: "",
    content: pmDoc(content),
    aliases: "[]",
    excludedAliases: "[]",
    contextMode: "mentioned",
    childrenBudget: "compact",
  });
  h.rows = new Map([
    [ids[0], row(ids[0], "start.")],
    [ids[1], row(ids[1], "other.")],
    [ids[2], row(ids[2], "right.")],
  ]);
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  const entries = [...h.rows.values()] as unknown as CodexEntry[];
  useCodexStore.setState({
    entries,
    completionTargets: entries,
    selectedEntry: entries[0],
  });
  installBridge();
  const tab = (nodeId: string): TabEntry => ({
    nodeId,
    contentType: "codex",
    isPreview: false,
  });
  useTabStore.setState({
    tabs: [tab(ids[0]), tab(ids[1])],
    activeTabId: ids[0],
    secondaryTabs: [tab(ids[2])],
    secondaryActiveTabId: ids[2],
    secondaryGroupOpen: true,
    activeGroupIndex: 0,
    tabStateHydrated: true,
    tabStateProjectId: PROJECT_ID,
  });
  return { id: ids[0], typed: "start.[move-test]" };
}

function GroupPane({ group }: { group: 0 | 1 }) {
  const nodeId = useTabStore((state) =>
    group === 0 ? state.activeTabId : state.secondaryActiveTabId,
  );
  // 製品の SceneEditor と同じ：タブ列に無い id は scene として描く。
  const tab = useTabStore((state) =>
    group === 0
      ? state.tabs.find((x) => x.nodeId === state.activeTabId)
      : state.secondaryTabs.find(
          (x) => x.nodeId === state.secondaryActiveTabId,
        ),
  );
  return nodeId ? (
    <EditorPane
      nodeId={nodeId}
      contentType={tab?.contentType ?? "scene"}
      groupIndex={group}
      onFocus={() => {}}
    />
  ) : null;
}

function SplitEditor() {
  return (
    <>
      <div data-editor-group="0">
        <GroupPane group={0} />
      </div>
      <div data-editor-group="1">
        <GroupPane group={1} />
      </div>
    </>
  );
}

const sleep = (ms: number) =>
  act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const liveEditorWithText = (text: string) =>
  h.editors.find((candidate) => {
    const editor = candidate as TiptapEditor;
    return !editor.isDestroyed && editor.state.doc.textContent === text;
  }) as TiptapEditor | undefined;

async function openAndType(container: HTMLElement, id: string) {
  await waitFor(() => expect(liveEditorWithText("start.")).toBeDefined(), {
    timeout: 10_000,
  });
  expect(
    container.querySelector('[data-editor-input-group="0"]'),
  ).not.toBeNull();
  const active = liveEditorWithText("start.")!;
  expect(active.state.doc.textContent).toBe("start.");
  act(() => {
    active.view.dom.dispatchEvent(new FocusEvent("focus"));
    active.commands.insertContentAt(
      active.state.doc.content.size - 1,
      "[move-test]",
    );
  });
  await sleep(60);
  expect(useTabStore.getState().activeTabId).toBe(id);
}

afterEach(async () => {
  h.failBody = false;
  await sleep(80);
  discardAllAutoSaves();
  cleanup();
  await sleep(40);
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useTabStore.setState(useTabStore.getInitialState());
});

const left = () => useTabStore.getState().tabs.map((tab) => tab.nodeId);
const right = () =>
  useTabStore.getState().secondaryTabs.map((tab) => tab.nodeId);
const move = (id: string, onMoved: () => void = () => {}) =>
  act(async () => {
    moveTabAfterSave({ nodeId: id, fromGroup: 0, toGroup: 1 }, onMoved);
  });

describe("保存できないタブは、面の間で移さない", () => {
  it.each([
    ["すぐ返る", 0],
    ["遅い", 500],
  ])(
    "保存の失敗中は移さずに通知し、直った後は移せて打った文が入る（保存が%s）",
    async (_label, delay) => {
      const d = seed();
      h.failBody = true;
      const view = render(<SplitEditor />);
      await openAndType(view.container, d.id);
      await waitFor(
        () =>
          expect(h.saves.some((s) => s.body === d.typed && !s.ok)).toBe(true),
        { timeout: 10_000 },
      );
      let moved = 0;
      await move(d.id, () => moved++);
      await waitFor(() =>
        expect(h.toasts).toContain(i18next.t("editor.tab.moveSaveFailed")),
      );
      expect(moved).toBe(0);
      expect(left()).toContain(d.id);
      expect(right()).not.toContain(d.id);
      expect(useTabStore.getState().activeTabId).toBe(d.id);
      expect(liveEditorWithText(d.typed)).toBeDefined();

      h.failBody = false;
      h.saveDelayMs = delay;
      let savesAtMove = 0;
      await move(d.id, () => {
        moved++;
        savesAtMove = h.saves.length;
      });
      await waitFor(() => expect(moved).toBe(1), { timeout: 10_000 });
      expect(right()).toContain(d.id);
      expect(left()).not.toContain(d.id);
      expect(dbBody(d.id)).toBe(d.typed);

      // 移した先は打った文を出し、そこで打った分も版の衝突なく保存できる。
      await sleep(1_500);
      // 元の面に残った保存が、移した後に書くことはない。
      expect(h.saves.length).toBe(savesAtMove);
      const moved1 = liveEditorWithText(d.typed)!;
      const toastsBefore = h.toasts.length;
      act(() => {
        moved1.view.dom.dispatchEvent(new FocusEvent("focus"));
        moved1.commands.insertContentAt(
          moved1.state.doc.content.size - 1,
          " more.",
        );
      });
      await waitFor(() => expect(dbBody(d.id)).toBe(d.typed + " more."), {
        timeout: 10_000,
      });
      expect(h.toasts.slice(toastsBefore)).toEqual([]);
      expect(h.saves.slice(-1)[0]?.ok).toBe(true);
      h.saveDelayMs = 0;
    },
    30_000,
  );

  // 切り替えの途中は面の保存の口が外れ、前の文書の未保存だけが残る。
  it("同じ面で別のタブへ切り替えた直後でも、保存できないタブは移さない", async () => {
    const d = seed();
    h.failBody = true;
    const view = render(<SplitEditor />);
    await openAndType(view.container, d.id);
    await waitFor(
      () => expect(h.saves.some((s) => s.body === d.typed && !s.ok)).toBe(true),
      { timeout: 10_000 },
    );
    h.saveDelayMs = 500;
    const other = useTabStore.getState().tabs[1].nodeId;
    await act(async () => {
      useTabStore.getState().setActiveTab(other);
    });
    let moved = 0;
    await move(d.id, () => moved++);
    await sleep(2_500);
    expect(moved).toBe(0);
    expect(left()).toContain(d.id);
    expect(right()).not.toContain(d.id);
    expect(h.toasts).toContain(i18next.t("editor.tab.moveSaveFailed"));
    h.saveDelayMs = 0;
  }, 30_000);

  it("切り替え前の保存が遅いだけなら、保存の後に移す", async () => {
    const d = seed();
    h.autoSaveDelay = 60_000;
    const view = render(<SplitEditor />);
    await openAndType(view.container, d.id);
    h.saveDelayMs = 500;
    const other = useTabStore.getState().tabs[1].nodeId;
    await act(async () => {
      useTabStore.getState().setActiveTab(other);
    });
    let savedAtMove = "";
    await move(d.id, () => {
      savedAtMove = dbBody(d.id);
    });
    expect(right()).not.toContain(d.id);
    await waitFor(() => expect(savedAtMove).toBe(d.typed), {
      timeout: 10_000,
    });
    expect(right()).toContain(d.id);
    h.autoSaveDelay = 250;
    h.saveDelayMs = 0;
  }, 30_000);

  it("未保存のタブは、保存してから移す", async () => {
    const d = seed();
    h.autoSaveDelay = 60_000;
    const view = render(<SplitEditor />);
    await openAndType(view.container, d.id);
    expect(dbBody(d.id)).toBe("start.");
    let savedAtMove = "";
    await move(d.id, () => {
      savedAtMove = dbBody(d.id);
    });
    await waitFor(() => expect(savedAtMove).toBe(d.typed), {
      timeout: 10_000,
    });
    expect(right()).toContain(d.id);
    h.autoSaveDelay = 250;
  }, 30_000);
});

const splitCommand = () =>
  act(async () => {
    runAppCommand("splitVertical", {
      phoneWorkspace: false,
      runtimeCapabilities: { genericProjectTransfer: false },
      onToggleExport: () => {},
      onOpenSettings: () => {},
    });
  });

describe("Ctrl+\\ は同じ文書を左右に出さず、現在のタブを保存してから右へ移す（問 135）", () => {
  it("打った直後（保存の前）の Ctrl+\\：右に今の文が出て、保存は成功し、左に同じタブは残らない", async () => {
    const d = seed();
    h.autoSaveDelay = 60_000;
    const view = render(<SplitEditor />);
    await openAndType(view.container, d.id);
    // 打った文はまだ DB に無い。
    expect(dbBody(d.id)).toBe("start.");
    await splitCommand();
    await waitFor(() => expect(right()).toContain(d.id), { timeout: 10_000 });
    // 移す前に保存が済み、右の画面はその本文を読む。
    expect(dbBody(d.id)).toBe(d.typed);
    expect(left()).not.toContain(d.id);
    await waitFor(() => expect(liveEditorWithText(d.typed)).toBeDefined(), {
      timeout: 10_000,
    });
    // 同じ文書を出す画面は 1 つだけ。
    expect(
      h.editors.filter(
        (candidate) =>
          !(candidate as TiptapEditor).isDestroyed &&
          (candidate as TiptapEditor).state.doc.textContent === d.typed,
      ),
    ).toHaveLength(1);
    // 移した先で続けて打った分も、版の衝突なく保存できる。
    h.autoSaveDelay = 250;
    const moved = liveEditorWithText(d.typed)!;
    const toastsBefore = h.toasts.length;
    act(() => {
      moved.view.dom.dispatchEvent(new FocusEvent("focus"));
      moved.commands.insertContentAt(
        moved.state.doc.content.size - 1,
        " more.",
      );
    });
    await waitFor(() => expect(dbBody(d.id)).toBe(d.typed + " more."), {
      timeout: 10_000,
    });
    expect(h.toasts.slice(toastsBefore)).toEqual([]);
    expect(h.saves.every((save) => save.ok)).toBe(true);
  }, 30_000);

  it("左のタブが 1 つだけの時の Ctrl+\\：左は空のエディタになり、移したタブは左へ足し直されない", async () => {
    const d = seed();
    h.autoSaveDelay = 60_000;
    const tab = (nodeId: string): TabEntry => ({
      nodeId,
      contentType: "codex",
      isPreview: false,
    });
    useTabStore.setState({
      tabs: [tab(d.id)],
      activeTabId: d.id,
      secondaryTabs: [],
      secondaryActiveTabId: null,
      secondaryGroupOpen: false,
    });
    const view = render(<SplitEditor />);
    await openAndType(view.container, d.id);
    await splitCommand();
    await waitFor(() => expect(right()).toEqual([d.id]), { timeout: 10_000 });
    expect(left()).toEqual([]);
    expect(useTabStore.getState().activeTabId).toBeNull();
    await waitFor(() => expect(liveEditorWithText(d.typed)).toBeDefined(), {
      timeout: 10_000,
    });
    // 空の左の画面は何も出さず、少し待っても左に足し直されない。
    await sleep(600);
    expect(left()).toEqual([]);
    expect(
      view.container.querySelector('[data-editor-input-group="0"]'),
    ).toBeNull();
    expect(dbBody(d.id)).toBe(d.typed);
    h.autoSaveDelay = 250;
  }, 30_000);
});
