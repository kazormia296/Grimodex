// @vitest-environment happy-dom
/**
 * 「保存せず閉じる」の後に書き終わった保存の受け手。中央を開き直した画面と詳細欄が、
 * 先に保存した文を後の保存で消さないこと。Rust と同じ版照合の模擬で DB への到着だけを
 * 待たせる。タブを閉じる操作、本文の編集、年表パネルの読み直しは実物。
 */
// 共通の mock。ほかの import より先に読む。
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { useCallback } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { isSummaryEditorDom } from "@/features/codex/components/summaryField.testSupport";

// 詳細欄と中央の読込み・保存の反映は、混んだ機械では既定の 1 秒に収まらない。
configure({ asyncUtilTimeout: 10_000 });

const PROJECT_ID = "project-1";

const h = Object.assign(paneMockState, {
  row: null as null | Record<string, unknown>,
  /** 次の保存を、版の照合の前（DB に届く前）で待たせる。 */
  holdArrival: null as null | Promise<void>,
  /** Phase の行（版は項目と別）。 */
  phase: null as null | Record<string, unknown>,
  saves: [] as { fields: string[]; base: number; ok: boolean }[],
});

import { EditorPane } from "./EditorPane";
import { TabBar } from "./TabBar";
import { useTabStore } from "./tabStore";
import { ChroniclePanel } from "@/features/chronicle/ChroniclePanel";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { CodexDetailContent } from "@/features/codex/components/CodexDetailContent";
import { SnippetDetailContent } from "@/features/snippets/SnippetDetailContent";
import { useRenamePropagationStore } from "@/features/codex/rename/renamePropagationStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { CodexEntry } from "@/features/codex/api";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import type { Snippet } from "@/features/snippets/api";
import { useProjectStore } from "@/features/project/projectStore";
import { codexEntries, codexEntryPhases, events, snippets } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";

type Kind = "codex" | "snippet" | "event";

const pmDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

function bodyText(kind: Kind): string {
  const raw = h.row![kind === "event" ? "detail" : "content"] as string;
  if (kind === "snippet") return raw.replace(/<[^>]+>/g, "");
  const walk = (n: { text?: string; content?: unknown[] }): string =>
    n.text ?? (n.content ?? []).map((c) => walk(c as never)).join("");
  return walk(JSON.parse(raw));
}

function installBridge(kind: Kind) {
  const table =
    kind === "codex" ? codexEntries : kind === "snippet" ? snippets : events;
  const tableName =
    kind === "codex"
      ? "codex_entries"
      : kind === "snippet"
        ? "snippets"
        : "events";
  const command =
    kind === "codex"
      ? /^codex_update$/
      : kind === "snippet"
        ? /^snippet_update$/
        : /^(agent_)?event_update$/;
  const rowsNow = () => {
    const row: Record<string, unknown> = {};
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      row[column.name] = key in h.row! ? h.row![key] : null;
    }
    return { ok: true, value: { rows: [row] } };
  };
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: { sql?: string; payload?: Record<string, unknown> },
    ) => {
      if (cmd === "db_execute") {
        // 行は列の順で読まれるので、1 列だけの問合せには 1 列で返す。
        if (/^select "project_id" from "codex_entries"/.test(args?.sql ?? "")) {
          return {
            ok: true,
            value: { rows: [{ project_id: PROJECT_ID }] },
          };
        }
        if (h.phase && /from "codex_entry_phases"/.test(args?.sql ?? "")) {
          const columns = Object.entries(getTableColumns(codexEntryPhases));
          const rows = [
            Object.fromEntries(
              columns.map(([key, column]) => [
                column.name,
                h.phase![key] ?? null,
              ]),
            ),
          ];
          return { ok: true, value: { rows } };
        }
        if (!new RegExp(`from "${tableName}"`).test(args?.sql ?? "")) {
          return { ok: true, value: { rows: [] } };
        }
        return rowsNow();
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 1 } };
      }
      if (
        cmd === "codex_mutate" &&
        args!.payload!.operation === "phase.update"
      ) {
        const payload = args!.payload!;
        const arrival = h.holdArrival;
        h.holdArrival = null;
        if (arrival) await arrival;
        const base = Number(payload.baseVersion);
        const version = Number(h.phase!.version);
        const fields = ["summaryOverride", "contentOverride"].filter(
          (k) => payload[k] !== undefined,
        );
        const ok = base === version;
        h.saves.push({ fields, base, ok });
        if (!ok) return { ok: false, error: "phase version conflict" };
        const next: Record<string, unknown> = {
          ...h.phase,
          version: version + 1,
        };
        for (const key of fields) next[key] = payload[key];
        h.phase = next;
        return { ok: true, value: null };
      }
      if (command.test(cmd)) {
        const payload = args!.payload!;
        const arrival = h.holdArrival;
        h.holdArrival = null;
        if (arrival) await arrival;
        const base = Number(payload.baseVersion);
        const version = Number(h.row!.version);
        const fields = ["name", "title", "summary", "content", "detail"].filter(
          (k) => payload[k] !== undefined,
        );
        const ok = base === version;
        h.saves.push({ fields, base, ok });
        if (ok) {
          const next: Record<string, unknown> = {
            ...h.row,
            version: version + 1,
          };
          for (const key of fields) next[key] = payload[key];
          h.row = next;
        }
        if (!ok) {
          return {
            ok: false,
            error: `version conflict: expected ${base} but database has ${version}`,
          };
        }
        return {
          ok: true,
          value: {
            entityId: h.row!.id,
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

function SnippetHost({ id }: { id: string }) {
  const snippet = useSnippetStore((s) =>
    s.selectedSnippet?.id === id ? s.selectedSnippet : null,
  );
  const update = useSnippetStore((s) => s.update);
  const onSave = useCallback(
    (
      i: string,
      data: Partial<{ title: string; content: string }>,
      options: { baseVersion: number },
    ) => update(i, data, options),
    [update],
  );
  return snippet ? (
    <SnippetDetailContent
      key={snippet.id}
      snippet={snippet}
      onSave={onSave}
      onDelete={() => {}}
    />
  ) : null;
}

function CodexHost() {
  const entry = useCodexStore((s) => s.selectedEntry);
  return entry ? (
    <CodexDetailContent key={entry.id} entry={entry} onDelete={() => {}} />
  ) : null;
}

const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** 試験が途中で失敗しても、待たせた応答を残さない（後の試験を巻き込む）。 */
const opens: (() => void)[] = [];

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  opens.push(open);
  return { promise, open };
}

let counter = 0;

function seed(kind: Kind) {
  counter += 1;
  const id = `${kind}-${counter}`;
  h.editors.length = 0;
  h.titles.length = 0;
  h.toasts.length = 0;
  useTabStore.setState({
    tabs: [],
    activeTabId: null,
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
  });
  h.saves.length = 0;
  h.holdArrival = null;
  h.phase = null;
  const common = {
    id,
    projectId: PROJECT_ID,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const row: Record<string, unknown> =
    kind === "event"
      ? { ...common, title: "E", detail: pmDoc("start."), ordinal: "a0" }
      : kind === "codex"
        ? {
            ...common,
            type: "character",
            name: "N",
            summary: "",
            content: pmDoc("start."),
            aliases: "[]",
            excludedAliases: "[]",
            contextMode: "mentioned",
            childrenBudget: "compact",
          }
        : { ...common, title: "S", content: "<p>start.</p>", usageCount: 0 };
  h.row = row;
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  if (kind === "codex") {
    useCodexStore.setState({
      entries: [row as unknown as CodexEntry],
      completionTargets: [
        { ...(row as Record<string, unknown>), contextMode: "always" },
      ] as never,
      selectedEntry: row as unknown as CodexEntry,
    });
  } else if (kind === "snippet") {
    useSnippetStore.setState({
      entries: [row as unknown as Snippet],
      selectedSnippet: row as unknown as Snippet,
    });
  }
  installBridge(kind);
  const key: DocumentKey =
    kind === "codex"
      ? { kind: "codex", id, phaseId: null }
      : kind === "snippet"
        ? { kind: "snippet", id }
        : { kind: "chronicle-event", id };
  return { kind, id, key };
}

type Doc = ReturnType<typeof seed>;

async function editorAfter(
  before: number,
  expected: string | null,
  editable = true,
) {
  await waitFor(
    () => {
      const e = h.editors[before] as TiptapEditor | undefined;
      expect(e?.isEditable).toBe(editable);
      if (expected !== null) expect(e!.state.doc.textContent).toBe(expected);
    },
    { timeout: 10_000 },
  );
  await sleep(80);
  return h.editors[before] as TiptapEditor;
}

async function openDetail(d: Doc, { bodyEditable }: { bodyEditable: boolean }) {
  const before = h.editors.length;
  const view = render(
    d.kind === "codex" ? <CodexHost /> : <SnippetHost id={d.id} />,
  );
  const editor = await editorAfter(before, bodyText(d.kind), bodyEditable);
  return { view, editor };
}

async function type(editor: TiptapEditor, text: string) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
  });
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  });
  await sleep(60);
}

/** 同じ文書の通知を覗く（最後の引数が「本文を運ばない保存」の保存前の版）。 */
function watch(key: DocumentKey) {
  const seen: { to: number; from: number | undefined; hasContent: boolean }[] =
    [];
  const handler = (
    binding: LoadedEditorBinding,
    content?: object,
    _context?: unknown,
    from?: number,
  ) => {
    seen.push({
      to: (binding as { loadedVersion: number }).loadedVersion,
      from,
      hasContent: content !== undefined,
    });
  };
  const instance = createEditorInstanceId("test-watch");
  registerPersistedBindingHandler(key, instance, handler);
  return {
    seen,
    stop: () => unregisterPersistedBindingHandler(key, instance, handler),
  };
}

afterEach(async () => {
  h.sceneMetaPanelOpen = false;
  h.autoSaveDelay = 600_000;
  opens.splice(0).forEach((open) => open());
  await new Promise((resolve) => setTimeout(resolve, 80));
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 20));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.setState({ conflicts: [] });
  useRenamePropagationStore.getState().close();
});

function Tabs() {
  const tab = useTabStore((s) =>
    s.tabs.find(({ nodeId }) => nodeId === s.activeTabId),
  );
  return (
    <>
      <TabBar groupIndex={0} />
      {tab && (
        <EditorPane
          nodeId={tab.nodeId}
          contentType={tab.contentType}
          groupIndex={0}
          onFocus={() => {}}
        />
      )}
    </>
  );
}
function open(d: Doc, phaseId?: string) {
  act(() => {
    const s = useTabStore.getState();
    if (d.kind === "codex") s.openCodexTab(d.id, phaseId);
    else if (d.kind === "snippet") s.openSnippetTab(d.id);
    else s.openChronicleEventTab(d.id, "E");
  });
}
function close(tabs: ReturnType<typeof render>, withSave = false) {
  fireEvent.click(tabs.getByTitle(i18next.t("common.close")));
  fireEvent.click(
    tabs.getByText(
      i18next.t(
        withSave ? "editor.tab.saveAndClose" : "editor.tab.closeWithoutSave",
      ),
    ),
  );
}
function armArrival() {
  const arrival = gate();
  h.holdArrival = arrival.promise;
  return arrival;
}
async function waitForArrival() {
  await waitFor(() => expect(h.holdArrival).toBeNull());
}
async function releaseArrival(arrival: ReturnType<typeof gate>) {
  await act(async () => arrival.open());
}
function noConflict() {
  expect(h.toasts).toEqual([]);
  expect(useExternalWriteStore.getState().conflicts).toEqual([]);
}
function seedPhase() {
  const d = seed("codex");
  h.sceneMetaPanelOpen = true;
  h.phase = {
    id: "phase-1",
    entryId: d.id,
    label: "P",
    anchorNodeId: "scene-1",
    summaryOverride: "s0",
    contentOverride: pmDoc("start."),
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  useTreeStore.setState({ activeSceneId: "scene-1" });
  usePhaseStore.setState({
    phasesByEntry: { [d.id]: [h.phase as unknown as CodexEntryPhase] },
    sceneTimeIndex: buildSceneTimeIndex([
      {
        id: "scene-1",
        projectId: PROJECT_ID,
        parentId: null,
        nodeType: "scene",
        sortOrder: "a0",
        storyTimeOrder: null,
      } as never,
    ]),
    resolutionMode: "reading",
  });
  return {
    ...d,
    key: { kind: "codex" as const, id: d.id, phaseId: "phase-1" },
  };
}

const latestEditor = () => h.editors.at(-1) as TiptapEditor;

describe("保存せず閉じた後に書き終わった保存", { timeout: 90_000 }, () => {
  it.each(["codex", "snippet", "event", "phase"] as const)(
    "開き直した中央は読み直し、先の文の後ろに書ける: %s",
    async (kind) => {
      const d = kind === "phase" ? seedPhase() : seed(kind);
      const phaseId = kind === "phase" ? "phase-1" : undefined;
      h.autoSaveDelay = 350;
      const saved = () =>
        kind === "phase"
          ? JSON.stringify(JSON.parse(h.phase!.contentOverride as string))
          : bodyText(d.kind);
      open(d, phaseId);
      const tabs = render(<Tabs />);
      const source = await editorAfter(0, "start.");
      const watcher = watch(d.key);
      try {
        const arrival = armArrival();
        await type(source, "[saved]");
        await waitForArrival();
        await type(source, "[discarded]");
        close(tabs);
        expect(useTabStore.getState().tabs).toEqual([]);
        const before = h.editors.length;
        open(d, phaseId);
        await editorAfter(before, "start.");
        await releaseArrival(arrival);
        await waitFor(() => expect(saved()).toContain("start.[saved]"));
        await waitFor(() =>
          expect(latestEditor().state.doc.textContent).toBe("start.[saved]"),
        );
        expect(watcher.seen).toEqual([]);
        await waitFor(() => expect(latestEditor().isEditable).toBe(true));
        await type(latestEditor(), "[new]");
        await waitFor(() => expect(saved()).toContain("start.[saved][new]"));
        expect(h.saves.map(({ base, ok }) => [base, ok])).toEqual([
          [0, true],
          [1, true],
        ]);
        noConflict();
      } finally {
        watcher.stop();
      }
    },
  );

  // 保存が 2 本並ぶ順。2 本目は閉じた後に始まる。中央を開き直しても、1 本目の後の
  // 「すべて保存して閉じる」が閉じ直すので、残る受け手は詳細欄。
  it.each(["codex", "snippet", "phase"] as const)(
    "自動保存の後ろに「すべて保存」が並んでから閉じても、詳細欄は先の文を残す: %s",
    async (kind) => {
      const d = kind === "phase" ? seedPhase() : seed(kind);
      const phaseId = kind === "phase" ? "phase-1" : undefined;
      h.autoSaveDelay = 350;
      const saved = () =>
        kind === "phase"
          ? JSON.stringify(JSON.parse(h.phase!.contentOverride as string))
          : bodyText(d.kind);
      open(d, phaseId);
      const tabs = render(<Tabs />);
      const source = await editorAfter(0, "start.");
      const { view } = await openDetail(d, { bodyEditable: false });
      const detailEditor = () =>
        (
          Array.from(view.container.querySelectorAll(".ProseMirror")).find(
            (el) => !isSummaryEditorDom(el),
          ) as HTMLElement & {
            editor: TiptapEditor;
          }
        )?.editor;
      const first = armArrival();
      await type(source, "[saved]");
      await waitForArrival();
      const second = armArrival();
      await type(source, "[more]");
      close(tabs, true);
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      close(tabs);
      await releaseArrival(first);
      await waitForArrival();
      await waitFor(() => {
        expect(detailEditor()?.isEditable).toBe(true);
        expect(detailEditor()?.state.doc.textContent).toBe("start.[saved]");
      });
      await releaseArrival(second);
      await waitFor(() => expect(saved()).toContain("[more]"));
      await act(async () => new Promise((r) => setTimeout(r, 300)));
      await type(detailEditor(), "[new]");
      await act(async () => flushAllAutoSaves());
      expect(saved()).toContain("start.[saved][more][new]");
    },
  );

  it.each([
    ["codex", false],
    ["snippet", false],
    ["phase", false],
    ["codex", true],
    ["snippet", true],
    ["phase", true],
  ] as const)(
    "詳細欄は読み直し、先の文の後ろに書ける: %s（閉じた後に開く=%s）",
    async (kind, openAfterDiscard) => {
      const d = kind === "phase" ? seedPhase() : seed(kind);
      const phaseId = kind === "phase" ? "phase-1" : undefined;
      const saved = () =>
        kind === "phase"
          ? JSON.stringify(JSON.parse(h.phase!.contentOverride as string))
          : bodyText(d.kind);
      open(d, phaseId);
      const tabs = render(<Tabs />);
      const source = await editorAfter(0, "start.");
      let detail = openAfterDiscard
        ? undefined
        : (await openDetail(d, { bodyEditable: false })).view;
      const detailEditor = () =>
        (
          Array.from(detail!.container.querySelectorAll(".ProseMirror")).find(
            (el) => !isSummaryEditorDom(el),
          ) as HTMLElement & {
            editor: TiptapEditor;
          }
        )?.editor;
      await type(source, "[saved]");
      const arrival = armArrival();
      close(tabs, true);
      await waitForArrival();
      await type(source, "[discarded]");
      close(tabs);
      if (!detail)
        detail = render(
          d.kind === "snippet" ? <SnippetHost id={d.id} /> : <CodexHost />,
        );
      await waitFor(() => {
        expect(detailEditor()?.isEditable).toBe(true);
        expect(detailEditor()?.state.doc.textContent).toBe("start.");
      });
      const watcher = watch(d.key);
      try {
        await releaseArrival(arrival);
        await waitFor(() => expect(saved()).toContain("start.[saved]"));
        await waitFor(() =>
          expect(detailEditor().state.doc.textContent).toBe("start.[saved]"),
        );
        expect(watcher.seen).toEqual([]);
      } finally {
        watcher.stop();
      }
      await type(detailEditor(), "[new]");
      await act(async () => flushAllAutoSaves());
      expect(saved()).toContain("start.[saved][new]");
      expect(h.saves.map(({ base, ok }) => [base, ok])).toEqual([
        [0, true],
        [1, true],
      ]);
      noConflict();
    },
  );

  it.each([false, true])(
    "出来事の詳細欄は先の文を残す（保存が終わる前に打つ=%s）",
    async (editBeforeRefresh) => {
      const d = seed("event");
      useWorkspaceStore.setState({
        activeWorkspaceId: "workspace-receiver",
        activeWorkspacePath: "/test.gdx",
        workspaceOpenRevision: 1,
        workspaceSwitchInProgress: false,
        workspaceHydrated: true,
      });
      open(d);
      const tabs = render(<Tabs />);
      const source = await editorAfter(0, "start.");
      const view = render(<ChroniclePanel />);
      act(() => {
        useChronicleStore.getState().setSelectedEventId(d.id);
      });
      const detail = () =>
        (
          view.container.querySelector(".ProseMirror") as
            | (HTMLElement & { editor: TiptapEditor })
            | null
        )?.editor;
      await waitFor(() => expect(detail()?.isEditable).toBe(false));
      await type(source, "[saved]");
      const arrival = armArrival();
      close(tabs, true);
      await waitForArrival();
      await type(source, "[discarded]");
      close(tabs);
      await waitFor(() => {
        expect(detail()?.isEditable).toBe(true);
        expect(detail()?.state.doc.textContent).toBe("start.");
      });
      if (editBeforeRefresh) await type(detail()!, "[pre]");
      await releaseArrival(arrival);
      if (editBeforeRefresh) {
        await act(async () => flushAllAutoSaves().catch(() => {}));
        await waitFor(() =>
          expect(view.queryByTestId("external-edit-conflict")).not.toBeNull(),
        );
        expect(detail()?.state.doc.textContent).toBe("start.[pre]");
        expect(bodyText("event")).toBe("start.[saved]");
        expect(h.saves.map(({ base, ok }) => [base, ok])).toEqual([[0, true]]);
      } else {
        await waitFor(() =>
          expect(detail()?.state.doc.textContent).toBe("start.[saved]"),
        );
        await type(detail()!, "[new]");
        await act(async () => flushAllAutoSaves());
        expect(bodyText("event")).toBe("start.[saved][new]");
        noConflict();
      }
    },
  );
});
