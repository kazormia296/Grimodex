// @vitest-environment happy-dom
/**
 * 本文を運ばない保存は項目の版を進める。保存前の版を持つ未保存の中央は版だけを引き継ぐ
 * （要約、題、詳細欄の名前の保存、中央の題からの改名など）。
 * 引き継がないと以後の保存が拒まれ続け、打った文が DB に入らない。
 * 中央は実物の拡張、native は版の一致を確かめる偽物。
 */
// 共通の mock。ほかの import より先に読む。
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import {
  replaceSummary,
  summaryText,
} from "@/features/codex/components/summaryField.testSupport";

const PROJECT_ID = "project-1";

const h = Object.assign(paneMockState, {
  row: null as null | Record<string, unknown>,
  /** 版の照合の後、応答を返す前に待たせる（中央の本文の保存の応答待ち）。 */
  holdReply: null as null | Promise<void>,
  /** 次の保存を、版の照合の前（DB に届く前）で待たせる。 */
  holdArrival: null as null | Promise<void>,
  /** Phase の行（版は項目と別）。 */
  phase: null as null | Record<string, unknown>,
  inheritedPhase: null as null | CodexEntryPhase,
  /** 次の Phase の保存が確定した直後（読み直しの前）に呼ぶ。 */
  afterPhaseSave: null as null | (() => void),
  /** Phase の独自項目の行。 */
  overrides: [] as { definitionId: string; value: string | null }[],
  /** 次の行の読込みを、呼ばれた時の行のまま待たせる。 */
  holdRead: null as null | Promise<void>,
  /** 本文を運ぶ保存を、版の衝突として拒む。 */
  rejectContent: false,
  saves: [] as { fields: string[]; base: number; ok: boolean }[],
});

import { EditorPane } from "./EditorPane";
import { keepMineInStandaloneEditor } from "./standaloneKeepMine";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "./document/documentKey";
import type { LoadedEditorBinding } from "./document/types";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  announcePersistedBinding,
  draftScope,
  retainEditorRecoveryDraft,
  retainedDraftFor,
  registerPersistedBindingHandler,
  saveScene,
  unregisterPersistedBindingHandler,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import * as codexDocumentLoader from "./document/loaders/loadCodexDocument";
import * as splitLineage from "./document/splitLineage";
import {
  isInlineAiPhaseBodyBlocked,
  readLoadedPhaseBodySource,
  UNTRACKED_PEER_BODY_SOURCE,
} from "./inlineAi/inlineAiPhaseBody";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { notifyOpenDocuments } from "@/features/concurrency/externalWriteFeed";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { CodexDetailContent } from "@/features/codex/components/CodexDetailContent";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { SnippetDetailContent } from "@/features/snippets/SnippetDetailContent";
import { useRenamePropagationStore } from "@/features/codex/rename/renamePropagationStore";
import { DraftTextField } from "@/features/chronicle/ChronicleInspector";
import { uiUpdateEvent } from "@/features/agent-writes/event";
import type { EventRow } from "@/features/chronicle/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { DetailsTab } from "@/features/codex/components/DetailsTab";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { CodexEntry } from "@/features/codex/api";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import type { Snippet } from "@/features/snippets/api";
import { useProjectStore } from "@/features/project/projectStore";
import { codexEntries, codexEntryPhases, events, snippets } from "@/db/schema";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";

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
          const phases = h.inheritedPhase
            ? [h.inheritedPhase, h.phase]
            : [h.phase];
          const rows = phases.map((phase: Record<string, unknown>) =>
            Object.fromEntries(
              columns.map(([key, column]) => [column.name, phase[key] ?? null]),
            ),
          );
          return { ok: true, value: { rows } };
        }
        if (/from "codex_phase_detail_overrides"/.test(args?.sql ?? "")) {
          const rows = h.overrides.map((override) => ({
            phase_id: h.phase!.id,
            definition_id: override.definitionId,
            value: override.value,
          }));
          return { ok: true, value: { rows } };
        }
        if (!new RegExp(`from "${tableName}"`).test(args?.sql ?? "")) {
          return { ok: true, value: { rows: [] } };
        }
        const reply = rowsNow();
        const gate = h.holdRead;
        h.holdRead = null;
        if (gate) await gate;
        return reply;
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 1 } };
      }
      if (
        cmd === "codex_mutate" &&
        args!.payload!.operation === "phase.aggregate"
      ) {
        // 独自項目の書込みも段階の版を進める。
        const base = Number(args!.payload!.baseVersion);
        if (base !== Number(h.phase!.version)) {
          return { ok: false, error: "phase version conflict" };
        }
        h.phase = { ...h.phase, version: base + 1 };
        h.overrides = args!.payload!.detailOverrides as typeof h.overrides;
        // 本物の Native と同じく、書いた版と履歴の受領（取引の ID）を返す。
        return {
          ok: true,
          value: {
            version: base + 1,
            maintenanceTransactionId: `phase-tx-${base}`,
          },
        };
      }
      if (
        cmd === "codex_mutate" &&
        args!.payload!.operation === "phase.update"
      ) {
        const payload = args!.payload!;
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
        const after = h.afterPhaseSave;
        h.afterPhaseSave = null;
        after?.();
        const held = h.holdReply;
        h.holdReply = null;
        if (held) await held;
        // Rust と同じく、書いた版と履歴の受領を返す。
        return {
          ok: true,
          value: {
            version: version + 1,
            maintenanceTransactionId: `phase-tx-${version}`,
          },
        };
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
        const ok =
          base === version &&
          !(h.rejectContent && payload.content !== undefined);
        h.saves.push({ fields, base, ok });
        if (ok) {
          const next: Record<string, unknown> = {
            ...h.row,
            version: version + 1,
          };
          for (const key of fields) next[key] = payload[key];
          h.row = next;
        }
        const gate = h.holdReply;
        h.holdReply = null;
        if (gate) await gate;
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

const panelOrigin = createEditorInstanceId("test-panel");

/**
 * ChroniclePanel の版の持ち方と通知の写し（送り手は ChroniclePanel.test で見る）。
 * 中央の保存の版は、保存が返った後に知る（実物は再読込み、ここでは通知）。
 * 偽の host なので、実物が版を得る再読込みの経路（uiUpdateEvent が年表の revision を進め、
 * ChroniclePanel が読み直す）は通らない。その経路は ChroniclePanel.test で見る。
 */
function EventHost({ id }: { id: string }) {
  const row = h.row as unknown as EventRow;
  const [title, setTitle] = useState(row.title);
  const versionRef = useRef(row.version);
  useEffect(() => {
    const instance = createEditorInstanceId("test-panel-version");
    const handler = (binding: LoadedEditorBinding) => {
      versionRef.current = (binding as { loadedVersion: number }).loadedVersion;
    };
    const key = { kind: "chronicle-event" as const, id };
    registerPersistedBindingHandler(key, instance, handler);
    return () => unregisterPersistedBindingHandler(key, instance, handler);
  }, [id]);
  const patchTitle = useCallback(
    async (title: string) => {
      const baseVersion = versionRef.current;
      const result = await uiUpdateEvent(
        { eventId: id, baseVersion, title },
        { suppressDocumentNotification: true },
      );
      versionRef.current = result.version;
      setTitle(title);
      announcePersistedBinding(
        { kind: "chronicle-event", id },
        panelOrigin,
        { kind: "chronicle-event", id, loadedVersion: result.version },
        undefined,
        undefined,
        baseVersion,
      );
    },
    [id],
  );
  return (
    <DraftTextField
      value={title}
      documentKey={{ kind: "chronicle-event", id }}
      onCommit={patchTitle}
      className="x"
    />
  );
}

function SnippetHost({ id }: { id: string }) {
  const snippet = useSnippetStore((s) => s.entries.find((e) => e.id === id));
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
  h.saves.length = 0;
  h.holdRead = null;
  h.holdReply = null;
  h.holdArrival = null;
  h.rejectContent = false;
  h.phase = null;
  h.inheritedPhase = null;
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
    useSnippetStore.setState({ entries: [row as unknown as Snippet] });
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

const pane = (d: Doc, groupIndex: 0 | 1 = 0) => (
  <EditorPane
    nodeId={d.id}
    contentType={d.kind === "event" ? "chronicle_event" : d.kind}
    groupIndex={groupIndex}
    onFocus={() => {}}
  />
);

async function openTab(d: Doc, groupIndex: 0 | 1 = 0) {
  const before = h.editors.length;
  render(pane(d, groupIndex));
  return editorAfter(before, bodyText(d.kind));
}

/**
 * 詳細欄を開く。本文欄が編集できるかは呼び手が期待を渡す（中央のタブが持つ Codex と
 * 断片の項目では読むだけ。event には本文欄が無いので使わない）。
 */
async function openDetail(d: Doc, { bodyEditable }: { bodyEditable: boolean }) {
  const before = h.editors.length;
  const view = render(
    d.kind === "codex" ? (
      <CodexHost />
    ) : d.kind === "snippet" ? (
      <SnippetHost id={d.id} />
    ) : (
      <EventHost id={d.id} />
    ),
  );
  const editor =
    d.kind === "event"
      ? undefined
      : await editorAfter(before, bodyText(d.kind), bodyEditable);
  return { view, editor };
}

type Detail = Awaited<ReturnType<typeof openDetail>>;

async function type(editor: TiptapEditor, text: string) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
  });
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  });
  await sleep(60);
}

/** 詳細欄の本文を運ばない保存を起こす。 */
function changeField(d: Doc, detail: Detail, value: string, shown?: string) {
  if (d.kind === "codex")
    return replaceSummary(
      detail.view.getByTestId("codex-detail-summary"),
      value,
    );
  const el = detail.view.getByDisplayValue(
    shown ?? (d.kind === "snippet" ? "S" : "E"),
  );
  act(() => {
    fireEvent.change(el, { target: { value } });
  });
}
const field = (d: Doc) =>
  d.kind === "codex"
    ? summaryDisplay(h.row!.summary as string)
    : (h.row!.title as string);

const waitField = (d: Doc, value: string) =>
  waitFor(() => expect(field(d)).toBe(value), { timeout: 8_000 });

/** 実物の欄の離脱（handleNameBlur）で改名する。 */
async function renameByBlur(detail: Detail, name: string) {
  const el = detail.view.getByTestId("codex-detail-name");
  act(() => {
    fireEvent.focus(el);
    fireEvent.change(el, { target: { value: name } });
  });
  await act(async () => {
    fireEvent.blur(el);
  });
  await waitFor(() => expect(h.row!.name).toBe(name));
}

/** 詳細欄の欄に今入っている値。 */
function shownField(d: Doc, detail: Detail, value: string) {
  return d.kind === "codex"
    ? summaryText(detail.view.getByTestId("codex-detail-summary"))
    : (detail.view.getByDisplayValue(value) as HTMLInputElement).value;
}

/** 中央の保存を始める。応答や到着を待たせている間は done が false のまま。 */
function startSave(d: Doc) {
  const state = { done: false, failed: false, finished: Promise.resolve() };
  act(() => {
    state.finished = saveScene(d.id)
      .catch(() => {
        state.failed = true;
      })
      .then(() => {
        state.done = true;
      });
  });
  return state;
}

/** 本文を運ぶ保存の欄の名前。 */
const bodyField = (kind: Kind) => (kind === "event" ? "detail" : "content");

async function save(d: Doc) {
  let failed = false;
  await act(async () => {
    await saveScene(d.id).catch(() => {
      failed = true;
    });
  });
  return !failed;
}

/** 同じ文書の通知を覗く（最後の引数が「本文を運ばない保存」の保存前の版）。 */
function watch(key: DocumentKey) {
  const seen: { to: number; from: number | undefined }[] = [];
  const handler = (
    binding: LoadedEditorBinding,
    _content?: object,
    _context?: unknown,
    from?: number,
  ) => {
    seen.push({
      to: (binding as { loadedVersion: number }).loadedVersion,
      from,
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

const KINDS: Kind[] = ["codex", "snippet", "event"];

describe("分割ペインで同期した Phase 本文の出所", { timeout: 60_000 }, () => {
  const sourceText = "継承した本文";
  const baseText = "start.";
  const suffix = "[追記]";

  function seedPhase(sourceId = "H") {
    const d = seed("codex");
    const phase = {
      id: "P",
      entryId: d.id,
      label: "P",
      anchorNodeId: "phase-anchor",
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: "always",
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    h.phase = phase;
    h.inheritedPhase = {
      ...phase,
      id: sourceId,
      label: sourceId,
      anchorNodeId: "source-anchor",
      contextModeOverride: sourceId === "H" ? "hidden" : "always",
      contentOverride: pmDoc(sourceText),
    };
    usePhaseStore.setState({
      sceneTimeIndex: {
        ...buildSceneTimeIndex([]),
        liveSceneCount: 2,
        readingOrder: new Map([
          ["source-anchor", 0],
          ["phase-anchor", 1],
        ]),
      },
      resolutionMode: "reading",
    });
    return d;
  }

  function renderPhase(d: Doc, groupIndex: 0 | 1 = 0) {
    return render(
      <EditorPane
        nodeId={d.id}
        contentType="codex"
        groupIndex={groupIndex}
        phaseIdOverride="P"
        onFocus={() => {}}
      />,
    );
  }

  async function openPhase(
    d: Doc,
    groupIndex: 0 | 1,
    text: string,
    edit = true,
  ) {
    const before = h.editors.length;
    renderPhase(d, groupIndex);
    const needsChoice =
      h.inheritedPhase?.contextModeOverride === "hidden" &&
      h.inheritedPhase.contentOverride !== null &&
      h.phase?.contentOverride === null;
    const editor = await editorAfter(before, text, !needsChoice);
    if (needsChoice && edit) {
      fireEvent.click(editor.view.dom);
      choose("copy");
      await waitFor(() => expect(editor.isEditable).toBe(true));
    }
    const key = h.titles
      .filter((props) => props.editor === editor)
      .at(-1)?.documentKey;
    expect(key).toEqual({ kind: "codex", id: d.id, phaseId: "P" });
    return { editor, key: key! };
  }

  function clearInheritedBody() {
    h.inheritedPhase = { ...h.inheritedPhase!, contentOverride: null };
    return act(async () => {
      await usePhaseStore
        .getState()
        .loadPhasesForEntry(h.inheritedPhase!.entryId);
    });
  }

  function append(editor: TiptapEditor) {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, suffix);
  }

  async function openMini(key: DocumentKey) {
    const before = h.editors.length;
    render(
      <CodexContentEditor
        content={pmDoc(baseText)}
        liveDocumentKey={key}
        onContentChange={vi.fn()}
      />,
    );
    return editorAfter(before, baseText);
  }

  function stubLineages(...lineages: splitLineage.Lineage[]) {
    const create = splitLineage.createSplitLineage;
    const spy = vi.spyOn(splitLineage, "createSplitLineage");
    for (const lineage of lineages) {
      spy.mockImplementationOnce((id) => ({
        ...create(id),
        current: () => lineage,
      }));
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
    useInlineAiStore.getState().reset();
    usePhaseStore.getState().resetForProject();
  });

  const choose = (action: "copy" | "empty" | "cancel") =>
    fireEvent.click(screen.getByText(i18next.t(`phase.${action}Action`)));

  const notice = { name: i18next.t("phase.copyNotice") };

  it("入力を待つ本文は貼り付けとツールバーの操作で選択を開く", async () => {
    const d = seedPhase();
    renderPhase(d);
    const editor = await editorAfter(0, sourceText, false);
    expect(fireEvent.paste(editor.view.dom)).toBe(false);
    expect(screen.getByRole("dialog", notice)).toBeTruthy();
    choose("cancel");
    act(() => {
      editor.chain().focus().toggleHeading({ level: 1 }).run();
    });
    expect(screen.getByRole("dialog", notice)).toBeTruthy();
    expect(editor.isActive("heading")).toBe(false);
    choose("cancel");
    act(() => {
      editor.chain().focus().toggleBold().run();
    });
    expect(screen.getByRole("dialog", notice)).toBeTruthy();
    expect(editor.isActive("bold")).toBe(false);
    expect(h.saves).toEqual([]);
  });

  it("上書き済みの本文は別の時期の公開設定を替えても取り消せる", async () => {
    const d = seedPhase();
    h.phase!.contentOverride = pmDoc(baseText);
    const { editor } = await openPhase(d, 0, baseText);
    await type(editor, suffix);
    expect(editor.can().undo()).toBe(true);
    const load = vi.spyOn(codexDocumentLoader, "loadCodexDocument");
    await act(async () => {
      const phases = usePhaseStore.getState().phasesByEntry[d.id];
      usePhaseStore.setState({
        phasesByEntry: {
          [d.id]: phases.map((p) =>
            p.id === "H" ? { ...p, contextModeOverride: "always" } : p,
          ),
        },
      });
    });
    expect(load).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent).toBe(baseText + suffix);
    act(() => {
      editor.commands.undo();
    });
    expect(editor.state.doc.textContent).toBe(baseText);
  });

  it("表示中の本文の出所が非公開になった時だけ選択を求める", async () => {
    const d = seedPhase("S");
    const { editor } = await openPhase(d, 0, sourceText);
    for (const mode of ["hidden", "always"]) {
      h.inheritedPhase!.contextModeOverride = mode;
      await act(async () => {
        await usePhaseStore.getState().loadPhasesForEntry(d.id);
      });
      await waitFor(() => expect(editor.isEditable).toBe(mode !== "hidden"));
      expect(!!screen.queryByRole("button", notice)).toBe(mode === "hidden");
    }
  });

  it.each(["copy", "empty", "cancel"] as const)(
    "自動解決した本文は入力の前に選ぶ：%s",
    async (action) => {
      const d = seedPhase();
      h.row!.contextMode = "hidden";
      useTreeStore.setState({ activeSceneId: "phase-anchor" });
      const view = render(pane(d));
      const editor = await editorAfter(0, sourceText, false);
      expect(editor.isEditable).toBe(false);
      fireEvent.compositionStart(editor.view.dom);
      expect(screen.queryByRole("dialog", notice)).toBeNull();
      fireEvent.compositionEnd(editor.view.dom);
      fireEvent.click(editor.view.dom);
      expect(screen.getByRole("dialog", notice)).toBeTruthy();
      fireEvent.paste(editor.view.dom);
      fireEvent.drop(editor.view.dom);
      act(() => append(editor));
      expect(editor.state.doc.textContent).toBe(sourceText);
      await save(d);
      expect(h.saves).toEqual([]);
      const focus = vi.spyOn(editor.view, "focus");
      choose(action);
      if (action === "cancel") {
        expect(editor.isEditable).toBe(false);
        fireEvent.click(screen.getByRole("button", notice));
        expect(screen.getByRole("dialog", notice)).toBeTruthy();
        view.unmount();
        await flushAllAutoSaves();
        expect(h.saves).toEqual([]);
        return;
      }
      await waitFor(() => expect(focus).toHaveBeenCalled());
      expect(editor.isEditable).toBe(true);
      const initial = action === "copy" ? sourceText : "";
      expect(editor.state.doc.textContent).toBe(initial);
      act(() => {
        editor.commands.undo();
      });
      expect(editor.state.doc.textContent).toBe(initial);
      if (action === "copy") await type(editor, suffix);
      view.unmount();
      await flushAllAutoSaves();
      expect(h.phase!.contentOverride).toBeTypeOf("string");
      expect(
        editor.schema.nodeFromJSON(
          JSON.parse(h.phase!.contentOverride as string),
        ).textContent,
      ).toBe(action === "copy" ? sourceText + suffix : "");
    },
  );

  it("写した本文の保存予約中に次の通知が届いたら、段階の本文と未保存の印を保ち帯を出す", async () => {
    h.Ribbon = (
      await vi.importActual<typeof import("./EditorPaneRibbon")>(
        "./EditorPaneRibbon",
      )
    ).EditorPaneRibbon;
    onTestFinished(() => {
      h.Ribbon = null;
    });
    const { editor, key } = await openPhase(seedPhase(), 0, sourceText);
    const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
    expect(dirty()).toBe(true);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    Object.assign(h.phase!, { version: 1, contentOverride: pmDoc("外の文") });
    await act(async () => {
      notifyOpenDocuments(
        {
          id: 1,
          sequence: 1,
          timestamp: 1,
          projectId: PROJECT_ID,
          sessionId: "other",
          eventUid: "phase-update",
          domain: "codex",
          opType: "phase.update",
          entityType: "phase",
          entityId: "P",
          sceneId: null,
          payload: "{}",
          prevHash: "0",
          hash: "1",
        },
        false,
        () => true,
      );
    });
    expect.soft(editor.getText()).toBe(sourceText);
    expect.soft(dirty()).toBe(true);
    expect.soft(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
  });

  it.each(["replaceOne", "replaceAll"] as const)(
    "時期指定の本文は選ぶまで %s を受けない",
    async (command) => {
      const d = seedPhase();
      renderPhase(d);
      const editor = await editorAfter(0, sourceText, false);
      act(() => {
        editor.commands.setFindQuery(sourceText);
        editor.commands[command](suffix);
      });
      expect(editor.state.doc.textContent).toBe(sourceText);
      expect(screen.getByRole("dialog", notice)).toBeTruthy();
      await save(d);
      expect(h.saves).toEqual([]);
      choose("copy");
      await waitFor(() => expect(editor.isEditable).toBe(true));
      act(() => {
        editor.commands[command](suffix);
      });
      await save(d);
      expect(editor.state.doc.textContent).toBe(suffix);
      expect(h.phase!.contentOverride).toContain(suffix);
    },
  );

  async function promptDraft(d: Doc, phaseCopyChoice?: "pending" | "chosen") {
    const key = { kind: "codex", id: d.id, phaseId: "P" } as const;
    const scope = draftScope(useTreeStore.getState().projectId);
    retainEditorRecoveryDraft(
      key,
      createEditorInstanceId("held"),
      {
        plainText: sourceText + suffix,
        prosemirror: JSON.parse(pmDoc(sourceText + suffix)),
      },
      { scope, version: 0, phaseCopyChoice },
    );
    const view = await openDraftChoice(d);
    return { key, scope, view };
  }

  async function openDraftChoice(d: Doc) {
    const view = renderPhase(d);
    // 面の読込みは、混んだ機械では既定の 1 秒に収まらない。
    const restore = await waitFor(
      () => {
        const choice = (
          h.titles.at(-1) as { loadFailure?: { choice?: React.ReactNode } }
        )?.loadFailure?.choice;
        expect(choice).toBeTruthy();
        return choice;
      },
      { timeout: 10_000 },
    );
    render(restore);
    return view;
  }

  async function restorePhase(d: Doc, phaseCopyChoice?: "pending" | "chosen") {
    const result = await promptDraft(d, phaseCopyChoice);
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    return result;
  }

  it("復元の回答待ちに継承元が非公開になったら、写すまで退避元の保存を再試行しない", async () => {
    const d = seedPhase("S");
    const view = renderPhase(d);
    const editor = await editorAfter(0, sourceText);
    const key = { kind: "codex", id: d.id, phaseId: "P" } as const;
    const scope = draftScope(useTreeStore.getState().projectId);
    const update = vi
      .spyOn(usePhaseStore.getState(), "updatePhase")
      .mockRejectedValueOnce(new Error("save failed"));
    act(() => append(editor));
    view.unmount();
    await waitFor(() => expect(update).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });

    await openDraftChoice(d);
    h.inheritedPhase!.contextModeOverride = "hidden";
    await act(async () => {
      await usePhaseStore.getState().loadPhasesForEntry(d.id);
    });
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    await screen.findByRole("dialog", notice, { timeout: 10_000 });
    choose("cancel");
    await expect(flushAllAutoSaves()).rejects.toThrow();
    expect(update).toHaveBeenCalledOnce();
    expect(h.phase!.contentOverride).toBeNull();
    expect(retainedDraftFor(key, scope)?.plainText).toBe(sourceText + suffix);

    fireEvent.click(screen.getByRole("button", notice));
    choose("copy");
    // 継承元の版を確認して、復元した本文を残す。
    await act(async () => {
      await keepMineInStandaloneEditor(key);
      useExternalWriteStore.getState().shiftConflict(key);
    });
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(h.phase!.contentOverride).toContain(sourceText + suffix);
    expect(retainedDraftFor(key, scope)).toBeUndefined();
  });

  it("復元の回答待ちに継承元が非公開になったら、保存済みの本文も選択まで保存しない", async () => {
    const d = seedPhase("S");
    const { key } = await promptDraft(d);
    h.inheritedPhase!.contextModeOverride = "hidden";
    await act(async () => {
      await usePhaseStore.getState().loadPhasesForEntry(d.id);
    });
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.openSavedBody")));
    await waitFor(() => expect(h.titles.at(-1)?.documentKey).toEqual(key), {
      timeout: 10_000,
    });
    const editor = h.editors[0] as TiptapEditor;
    act(() => append(editor));
    await save(d);
    expect(h.phase!.contentOverride).toBeNull();
    expect(editor.getText()).toBe(sourceText);
    expect(editor.isEditable).toBe(false);
    expect(screen.getByRole("dialog", notice)).toBeTruthy();
  });

  it.each(["cancel", "empty"] as const)(
    "復元した本文を写さない選択でも元の下書きを取り出せる：%s",
    async (action) => {
      const d = seedPhase();
      const { key, scope, view } = await restorePhase(d);
      await screen.findByRole("dialog", notice);
      await save(d);
      expect(h.saves).toEqual([]);
      choose(action);
      if (action === "empty") {
        const editor = h.editors[0] as TiptapEditor;
        await waitFor(() => expect(editor.isEditable).toBe(true));
        act(() => {
          editor.commands.undo();
        });
        expect(editor.state.doc.textContent).toBe("");
        await type(editor, "new");
        await save(d);
        expect(h.phase!.contentOverride).toContain("new");
      }
      view.unmount();
      await flushAllAutoSaves();
      expect(retainedDraftFor(key, scope)?.plainText).toBe(sourceText + suffix);
      if (action === "cancel") expect(h.saves).toEqual([]);
      else {
        expect(h.phase!.contentOverride).toBeTypeOf("string");
        expect(h.phase!.contentOverride).not.toContain(sourceText);
      }
    },
  );

  it("保存済みの上書きがある時は、退避した本文を写さずに保存済みの表示へ戻れる", async () => {
    const d = seedPhase();
    h.phase!.contentOverride = pmDoc("保存済み");
    h.phase!.version = 2;
    const { key, scope } = await restorePhase(d, "pending");
    await screen.findByRole("dialog", notice);
    choose("empty");
    await save(d);
    const editor = h.editors[0] as TiptapEditor;
    expect(editor.state.doc.textContent).toBe("保存済み");
    expect(h.saves).toEqual([]);
    expect(retainedDraftFor(key, scope)?.plainText).toBe(sourceText + suffix);
  });

  it("写す選択を済ませた下書きは確認を繰り返さない", async () => {
    const d = seedPhase();
    await restorePhase(d, "chosen");
    await editorAfter(0, sourceText + suffix);
    expect(screen.queryByText(i18next.t("phase.copyNotice"))).toBeNull();
  });

  it("表示中の時期の上書きを消すと本文を選び直せる", async () => {
    const d = seedPhase();
    const { editor } = await openPhase(d, 0, sourceText);
    await type(editor, suffix);
    expect(await save(d)).toBe(true);
    expect(h.phase!.contentOverride).toContain(suffix);
    h.phase!.contentOverride = null;
    await act(async () => {
      await usePhaseStore.getState().loadPhasesForEntry(d.id);
    });
    await waitFor(() => expect(editor.state.doc.textContent).toBe(sourceText));
    expect(editor.isEditable).toBe(false);
    fireEvent.click(editor.view.dom);
    choose("cancel");
    await save(d);
    expect(h.phase!.contentOverride).toBeNull();
  });

  it("継承元で本文の上書きが変わると表示と選択を取り直す", async () => {
    const d = seedPhase();
    renderPhase(d);
    const editor = await editorAfter(0, sourceText, false);
    fireEvent.click(editor.view.dom);
    await clearInheritedBody();
    await waitFor(() => expect(editor.state.doc.textContent).toBe(baseText));
    expect(screen.queryByText(i18next.t("phase.copyNotice"))).toBeNull();
    expect(editor.isEditable).toBe(true);
    h.inheritedPhase!.contentOverride = pmDoc(sourceText);
    await act(async () => {
      await usePhaseStore.getState().loadPhasesForEntry(d.id);
    });
    await waitFor(() => expect(editor.state.doc.textContent).toBe(sourceText));
    expect(editor.isEditable).toBe(false);
    expect(h.saves).toEqual([]);
  });

  it("時期を並べ替えると本文とその出所を取り直す", async () => {
    const d = seedPhase();
    renderPhase(d);
    const editor = await editorAfter(0, sourceText, false);
    fireEvent.click(editor.view.dom);
    expect(screen.getByRole("dialog", notice)).toBeTruthy();
    act(() => {
      const index = usePhaseStore.getState().sceneTimeIndex;
      usePhaseStore.setState({
        sceneTimeIndex: {
          ...index,
          revision: index.revision + 1,
          readingOrder: new Map([
            ["phase-anchor", 0],
            ["source-anchor", 1],
          ]),
        },
      });
    });
    await waitFor(() => expect(editor.state.doc.textContent).toBe(baseText));
    expect(screen.queryByText(i18next.t("phase.copyNotice"))).toBeNull();
    expect(editor.isEditable).toBe(true);
    await type(editor, suffix);
    expect(await save(d)).toBe(true);
    expect(h.phase!.contentOverride).toContain(baseText + suffix);
    expect(h.phase!.contentOverride).not.toContain(sourceText);
  });

  it("hidden の Phase 由来の全文を受け取ったペインはインライン AI への送信を止める", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await clearInheritedBody();
    const b = await openPhase(d, 1, baseText);
    expect(a.key).not.toBe(b.key);
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
    const notify = vi.spyOn(toast, "info");

    await type(a.editor, suffix);

    expect(b.editor.state.doc.textContent).toBe(sourceText + suffix);
    expect(readLoadedPhaseBodySource(b.key)).toBe("H");
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.any(String), {
      id: "inlineAi.phaseBodyInheritedHidden",
    });
  });

  it.each([
    ["非公開 Phase の出所", "H"],
    ["出所不明の印", UNTRACKED_PEER_BODY_SOURCE],
  ])(
    "全文の取り込みで生成ブロックが補正されても%sを記録する",
    async (_, source) => {
      const d = seedPhase();
      await clearInheritedBody();
      const b = await openPhase(d, 1, baseText);
      expect(readLoadedPhaseBodySource(b.key)).toBeNull();
      expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);

      // 末尾の見出しに段落を補う処理が、生成ブロックの編集済み判定も起こす。
      const sent = b.editor.schema.nodeFromJSON({
        type: "doc",
        content: [
          {
            type: "generatedProseBlock",
            attrs: { modified: false },
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: sourceText }],
              },
            ],
          },
          { type: "heading", content: [{ type: "text", text: suffix }] },
        ],
      });
      sent.check();
      const senderVersion =
        source === "H"
          ? Object.assign(() => 0, { bodySourcePhaseId: source })
          : undefined;
      act(() => {
        useSceneContentStore
          .getState()
          .setLiveContent(b.key, sent.toJSON(), -1, senderVersion);
      });

      await waitFor(() => {
        expect(b.editor.state.doc.textContent).toBe(sourceText + suffix);
      });
      expect(b.editor.state.doc.firstChild?.attrs.modified).toBe(true);
      expect(b.editor.state.doc.eq(sent)).toBe(false);
      expect(readLoadedPhaseBodySource(b.key)).toBe(source);
      expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
    },
  );

  it("AI 差分を表示中のペインが全文置換を拒んだときは本文の出所を保つ", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await clearInheritedBody();
    const b = await openPhase(d, 1, baseText);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
    act(() => {
      useInlineAiStore.setState({
        status: "diffShown",
        activeEditor: b.editor,
      });
    });

    await type(a.editor, suffix);

    expect(a.editor.state.doc.textContent).toBe(sourceText + suffix);
    expect(b.editor.state.doc.textContent).toBe(baseText);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
  });

  it("公開 Phase 由来の全文を受け取ったペインはインライン AI へ送れる", async () => {
    const d = seedPhase("S");
    const a = await openPhase(d, 0, sourceText);
    await type(a.editor, suffix);
    await clearInheritedBody();
    const b = await openPhase(d, 1, baseText);

    await type(a.editor, suffix);

    expect(b.editor.state.doc.textContent).toBe(sourceText + suffix.repeat(2));
    expect(readLoadedPhaseBodySource(b.key)).toBe("S");
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
  });

  it("送り手の出所が未記録なら全文を当てても受け手の記録を保つ", async () => {
    const d = seedPhase();
    const load = codexDocumentLoader.loadCodexDocument;
    const loadWithoutSource = vi
      .spyOn(codexDocumentLoader, "loadCodexDocument")
      .mockImplementation(async (...args) => ({
        ...(await load(...args)),
        codexContentSourcePhaseId: undefined,
      }));
    const a = await openPhase(d, 0, sourceText);
    loadWithoutSource.mockRestore();
    expect(readLoadedPhaseBodySource(a.key)).toBeUndefined();
    const b = await openPhase(d, 1, sourceText, false);

    await type(a.editor, suffix);

    expect(b.editor.state.doc.textContent).toBe(sourceText + suffix);
    expect(readLoadedPhaseBodySource(b.key)).toBe("H");
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
  });

  it("同じ本文の写しを当てなかったときは受け手の記録を保つ", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    h.row!.content = pmDoc(sourceText + suffix);
    await clearInheritedBody();
    const b = await openPhase(d, 1, sourceText + suffix);
    const before = b.editor.state.doc;

    await type(a.editor, suffix);

    expect(before.eq(b.editor.schema.nodeFromJSON(a.editor.getJSON()))).toBe(
      true,
    );
    expect(b.editor.state.doc).toBe(before);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
    act(() => {
      useSceneContentStore
        .getState()
        .setLiveContent(b.key, b.editor.getJSON(), -1);
    });
    await sleep(60);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
  });

  it.each(["保存版", "lineage"] as const)(
    "受け手が %s の古い写しを捨てるときは出所を保つ",
    async (older) => {
      if (older === "lineage") stubLineages({}, { receiver: 1 });
      const d = seedPhase();
      const a = await openPhase(d, 0, sourceText);
      await clearInheritedBody();
      if (older === "保存版") h.phase!.version = 1;
      const b = await openPhase(d, 1, baseText);

      await type(a.editor, suffix);

      expect(b.editor.state.doc.textContent).toBe(baseText);
      expect(readLoadedPhaseBodySource(b.key)).toBeNull();
      expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
    },
  );

  it("受け手の本文が未保存で写しを当てないときは出所を保つ", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await clearInheritedBody();
    const b = await openPhase(d, 1, baseText);

    act(() => {
      append(b.editor);
      append(a.editor);
    });
    await sleep(60);

    expect(b.editor.state.doc.textContent).toBe(baseText + suffix);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
    act(() => {
      useSceneContentStore
        .getState()
        .setLiveContent(b.key, a.editor.getJSON(), -1);
    });
    await sleep(60);
    expect(b.editor.state.doc.textContent).toBe(baseText + suffix);
    expect(readLoadedPhaseBodySource(b.key)).toBeNull();
  });

  it("後から開いたペインへの再発行でも本文の出所を運ぶ", async () => {
    // Codex は通常 lineage を持たないので、再発行の既存の条件だけ試験で満たす。
    stubLineages({});
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await type(a.editor, suffix);
    await clearInheritedBody();

    const b = await openPhase(d, 1, sourceText + suffix);

    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
  });

  it("同じフレームで小さい編集欄の写しを当てても出所を取り違えない", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await clearInheritedBody();
    const b = await openPhase(d, 1, baseText);
    const mini = await openMini(b.key);

    act(() => {
      append(a.editor);
      append(mini);
    });
    await sleep(60);

    expect(b.editor.state.doc.textContent).toBe(baseText + suffix);
    expect(readLoadedPhaseBodySource(b.key)).toBe(UNTRACKED_PEER_BODY_SOURCE);
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
  });

  it("小さい編集欄を経由した Phase 本文は出所不明として止め、再発行でもその印を運ぶ", async () => {
    const d = seedPhase();
    const a = await openPhase(d, 0, sourceText);
    await clearInheritedBody();
    const mini = await openMini(a.key);
    await type(a.editor, suffix);
    expect(mini.state.doc.textContent).toBe(sourceText + suffix);

    // 後から開いたペインへの再発行に必要な回数表を B に持たせる。
    stubLineages({});
    const b = await openPhase(d, 1, baseText);
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);

    await type(mini, suffix);

    expect(b.editor.state.doc.textContent).toBe(sourceText + suffix.repeat(2));
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(true);
    expect(readLoadedPhaseBodySource(b.key)).toBe(UNTRACKED_PEER_BODY_SOURCE);

    await type(b.editor, suffix);
    const c = await openPhase(d, 0, sourceText + suffix.repeat(3));
    expect(readLoadedPhaseBodySource(c.key)).toBe(UNTRACKED_PEER_BODY_SOURCE);
    expect(isInlineAiPhaseBodyBlocked(c.key)).toBe(true);

    h.phase!.contentOverride = pmDoc("P 自身の本文");
    await act(async () => {
      await usePhaseStore.getState().loadPhasesForEntry(d.id);
    });
    expect(readLoadedPhaseBodySource(b.key)).toBe(UNTRACKED_PEER_BODY_SOURCE);
    expect(isInlineAiPhaseBodyBlocked(b.key)).toBe(false);
  });

  it("小さい編集欄の写しをベースに当てても出所の記録は変えない", async () => {
    const d = seed("codex");
    const editor = await openTab(d);
    const key = h.titles.at(-1)!.documentKey!;
    expect(key).toEqual(d.key);
    const before = readLoadedPhaseBodySource(key);
    const mini = await openMini(key);

    await type(mini, suffix);

    expect(editor.state.doc.textContent).toBe(baseText + suffix);
    expect(readLoadedPhaseBodySource(key)).toBe(before);
    expect(isInlineAiPhaseBodyBlocked(key)).toBe(false);
  });
});

describe("本文を運ばない保存の版の引継ぎ", { timeout: 40_000 }, () => {
  it.each(KINDS)(
    "%s: 中央が未保存の時に詳細欄の保存が入っても、中央の次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      changeField(d, detail, "meta");
      await waitField(d, "meta");
      await sleep(60);
      // 版だけの引継ぎ。本文と未保存の印は変えない。
      expect(tab.state.doc.textContent).toContain("[T1]");
      expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(
        true,
      );
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1]");
      expect(field(d)).toBe("meta");
    },
  );

  it("codex: 詳細欄の名前の保存も版を引き継ぐ（未保存の中央の文は残り、保存が通る）", async () => {
    const d = seed("codex");
    const tab = await openTab(d);
    const detail = await openDetail(d, { bodyEditable: false });
    await type(tab, "[T1]");
    await renameByBlur(detail, "N2");
    // 名前の確定は、波及の前に自項目の中央の未保存を保存する。版を引き継いでいるので通る。
    await waitFor(() => expect(bodyText("codex")).toBe("start.[T1]"));
    expect(tab.state.doc.textContent).toBe("start.[T1]");
    expect(await save(d)).toBe(true);
    expect(h.row!.name).toBe("N2");
  });

  // 名前の確定は、波及の準備の前に、詳細欄の未保存の下書き → 自項目の中央の順に保存し切る。
  // 旧名が中央の未保存の文にだけある場合も、保存した後の DB に旧名が入る（確認画面の出現は
  // 実 Chromium の codexRenameFlow.browser.test.tsx で見る。この足場の偽物は列を絞った問い合わせに
  // 答えないので、波及の候補は出ない）。
  it("codex: 中央が未保存の改名では、波及の前に中央が保存され、旧名が DB に入る", async () => {
    const d = seed("codex");
    const tab = await openTab(d);
    const detail = await openDetail(d, { bodyEditable: false });
    await type(tab, " Alice [T1]");
    h.row = { ...h.row, name: "Alice" };
    useCodexStore.setState({
      entries: [h.row as unknown as CodexEntry],
      selectedEntry: h.row as unknown as CodexEntry,
    });
    h.toasts.length = 0;
    await renameByBlur(detail, "Bobby");
    await waitFor(() => expect(bodyText("codex")).toBe("start. Alice [T1]"));
    expect(h.saves).not.toContainEqual(expect.objectContaining({ ok: false }));
    expect(h.toasts).toEqual([]);
  });

  // 中央が開いている間、詳細欄の本文は読むだけなので、両面の本文が未保存になる並びは
  // 作れない。中央の本文の保存が版の衝突で拒まれた場合は、保存し切れないので波及を
  // 行わず、打った文は画面に残り、後の保存で DB に入る（名前は変わっている）。
  it("codex: 中央の本文の保存が拒まれたら、波及は行わず、打った文は残る（詳細欄の本文は読むだけ）", async () => {
    const d = seed("codex");
    const tab = await openTab(d);
    const detail = await openDetail(d, { bodyEditable: false });
    expect(detail.editor!.isEditable).toBe(false);
    await type(tab, " Alice [T1]");
    h.row = { ...h.row, name: "Alice" };
    useCodexStore.setState({
      entries: [h.row as unknown as CodexEntry],
      selectedEntry: h.row as unknown as CodexEntry,
    });
    h.toasts.length = 0;
    h.rejectContent = true;
    await renameByBlur(detail, "Bobby");
    await sleep(900);
    expect(useRenamePropagationStore.getState().pending).toBeNull();
    expect(h.row!.name).toBe("Bobby");
    // 中央の保存は拒まれた。打った文は画面に残る。
    expect(h.saves).toContainEqual(
      expect.objectContaining({ fields: ["content"], ok: false }),
    );
    expect(tab.state.doc.textContent).toContain("[T1]");
    // 失敗の通知は保存した側（store の版の衝突）が出し、波及を行わないことを 1 回だけ重ねる。
    expect(h.toasts).toEqual([
      i18next.t("codex.store.editConflict"),
      i18next.t("codex.rename.draftSaveFailed"),
    ]);
    h.rejectContent = false;
    expect(await save(d)).toBe(true);
    expect(bodyText("codex")).toBe("start. Alice [T1]");
    // 本文を運んだ保存は中央のものだけ（詳細欄は書かない）。
    expect(
      h.saves.filter((x) => x.fields.includes("content")).map((x) => x.ok),
    ).toEqual([false, true]);
  });

  it.each(["codex", "snippet"] as Kind[])(
    "%s: 中央が先に保存した後の、詳細欄の本文を運ばない保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      // 詳細欄に下書きがある間に、中央が保存する。
      changeField(d, detail, "meta");
      await type(tab, "[T1]");
      expect(await save(d)).toBe(true);
      await waitField(d, "meta");
      expect(bodyText(kind)).toBe("start.[T1]");
      expect(h.saves.every((s) => s.ok)).toBe(true);
    },
  );

  it.each(KINDS)(
    "%s: 中央の保存の応答待ちに詳細欄が保存しても、文は残り次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      changeField(d, detail, "meta");
      await waitField(d, "meta");
      await sleep(60);
      // 中央の保存を版の照合の後で待たせ、その間に詳細欄がもう 1 度保存する。
      const reply = gate();
      h.holdReply = reply.promise;
      const central = startSave(d);
      await waitFor(() => expect(h.saves).toHaveLength(2));
      // 待たせたのは中央の本文の保存。
      expect(h.holdReply).toBeNull();
      expect(h.saves[1]!.fields).toEqual([bodyField(kind)]);
      changeField(d, detail, "meta2", "meta");
      await waitFor(() => expect(h.saves).toHaveLength(3), { timeout: 8_000 });
      // 詳細欄はまだ中央の版を知らないので 1 回拒まれる。
      expect(h.saves[2]!.ok).toBe(false);
      expect(central.done).toBe(false);
      await act(async () => {
        reply.open();
        await central.finished;
      });
      await sleep(80);
      expect(bodyText(kind)).toBe("start.[T1]");
      await type(tab, "[T2]");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1][T2]");
      changeField(d, detail, "meta3", "meta2");
      await waitField(d, "meta3");
      // 拒否は通知だけで、衝突の帯は積まない（自動保存は止まらない）。
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it.each(KINDS)(
    "%s: 詳細欄の通知が中央の拒否より先に届いても、次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      const detailReply = gate();
      h.holdReply = detailReply.promise;
      const peer = watch(d.key);
      changeField(d, detail, "meta");
      await waitFor(() => expect(h.saves).toHaveLength(1), { timeout: 8_000 });
      expect(h.holdReply).toBeNull();
      const tabReply = gate();
      h.holdReply = tabReply.promise;
      const central = startSave(d);
      await waitFor(() => expect(h.saves).toHaveLength(2));
      // 詳細欄の通知はまだ出ていない。2 つ目の hold は中央の本文の保存が取った。
      expect(h.holdReply).toBeNull();
      expect(h.saves[1]!.fields).toEqual([bodyField(kind)]);
      expect(peer.seen).toEqual([]);
      await act(async () => {
        detailReply.open();
      });
      await sleep(80);
      // 詳細欄の通知が届いた時、中央はまだ応答待ち。
      expect(peer.seen).toEqual([{ to: 1, from: 0 }]);
      expect(central.done).toBe(false);
      peer.stop();
      await act(async () => {
        tabReply.open();
        await central.finished;
      });
      expect(central.failed).toBe(true);
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      expect(tab.state.doc.textContent).toBe("start.[T1]");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1]");
      expect(field(d)).toBe("meta");
    },
  );

  it.each(KINDS)(
    "%s: 詳細欄の保存の応答待ちに中央が保存して拒まれても、次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      const reply = gate();
      h.holdReply = reply.promise;
      const peer = watch(d.key);
      changeField(d, detail, "meta");
      await waitFor(() => expect(h.saves).toHaveLength(1), { timeout: 8_000 });
      expect(h.holdReply).toBeNull();
      // DB は先に進んでいる。中央の保存は 1 回だけ拒まれる。
      h.toasts.length = 0;
      expect(await save(d)).toBe(false);
      // 拒まれた時、詳細欄はまだ応答待ち（通知が出ていない）。
      expect(h.saves[1]).toMatchObject({
        fields: [bodyField(kind)],
        ok: false,
      });
      expect(peer.seen).toEqual([]);
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      // 拒否は今までと同じ通知だけ（年表は保存の失敗を呼び手に返すだけ）。
      expect(h.toasts).toHaveLength(kind === "event" ? 0 : 1);
      await act(async () => {
        reply.open();
      });
      await sleep(80);
      expect(peer.seen).toEqual([{ to: 1, from: 0 }]);
      peer.stop();
      expect(tab.state.doc.textContent).toBe("start.[T1]");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1]");
      expect(field(d)).toBe("meta");
    },
  );

  it.each(KINDS)(
    "%s: 中央の保存が DB に届く前に詳細欄の保存が届いても、次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      const central = startSave(d);
      await waitFor(() => expect(h.holdArrival).toBeNull());
      changeField(d, detail, "meta");
      await waitField(d, "meta");
      await sleep(60);
      // 詳細欄の保存が通った時、中央の保存は DB に届いていない。
      expect(central.done).toBe(false);
      expect(h.saves.map((x) => x.fields)).not.toContainEqual([
        bodyField(kind),
      ]);
      expect(h.saves).toHaveLength(1);
      await act(async () => {
        arrival.open();
        await central.finished;
      });
      expect(h.saves[1]!.fields).toEqual([bodyField(kind)]);
      // 中央の拒否はこの 1 回だけ。
      expect(central.failed).toBe(true);
      expect(h.saves.map((x) => x.ok)).toEqual([true, false]);
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      expect(tab.state.doc.textContent).toBe("start.[T1]");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1]");
      expect(field(d)).toBe("meta");
    },
  );

  it.each(KINDS)(
    "%s: 詳細欄の保存が 1 回拒まれても、打った値が欄に残り、次の保存が通る",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(tab, "[T1]");
      const reply = gate();
      h.holdReply = reply.promise;
      const central = startSave(d);
      await waitFor(() => expect(h.saves).toHaveLength(1));
      expect(h.holdReply).toBeNull();
      expect(h.saves[0]!.fields).toEqual([bodyField(kind)]);
      changeField(d, detail, "meta");
      await waitFor(() => expect(h.saves).toHaveLength(2), { timeout: 8_000 });
      expect(h.saves[1]!.ok).toBe(false);
      expect(central.done).toBe(false);
      await act(async () => {
        reply.open();
        await central.finished;
      });
      await sleep(80);
      expect(shownField(d, detail, "meta")).toBe("meta");
      expect(field(d)).not.toBe("meta");
      // 打ち直さずに、次の保存（切替や終了の flush）を起こす。中央に残る予約の
      // 再保存（本文は DB と同じ）が同じ flush に並ぶと、そちらは拒まれ得る。
      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });
      await sleep(80);
      expect(field(d)).toBe("meta");
      expect(shownField(d, detail, "meta")).toBe("meta");
      await type(tab, "[T2]");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[T1][T2]");
      expect(field(d)).toBe("meta");
    },
  );

  it.each(KINDS)(
    "%s: 分割の 2 面がどちらも未保存なら、両方が版を引き継ぐ",
    async (kind) => {
      const d = seed(kind);
      const left = await openTab(d, 0);
      const right = await openTab(d, 1);
      const detail = await openDetail(d, { bodyEditable: false });
      await type(left, "[L]");
      await sleep(80);
      await type(right, "[R]");
      await sleep(80);
      changeField(d, detail, "meta");
      await waitField(d, "meta");
      await sleep(60);
      await save(d);
      // 2 面とも詳細欄の保存の後の版で保存する。片方が先に通った後の 2 面の衝突は、
      // 詳細欄の保存が無い時の分割と同じで、この直しの外。
      expect(h.saves.slice(1)).toEqual([
        expect.objectContaining({ base: 1, ok: true }),
        expect.objectContaining({ base: 1, ok: false }),
      ]);
      expect(bodyText(kind)).toContain("[L]");
      expect(right.state.doc.textContent).toContain("[R]");
      expect(field(d)).toBe("meta");
    },
  );

  it.each(KINDS)(
    "%s: 中央の題の保存は、分割の未保存の相手にも版を引き継ぐ",
    async (kind) => {
      const d = seed(kind);
      await openTab(d, 0);
      await sleep(60);
      const leftTitle = () => h.titles.at(-1)!;
      const leftProps = leftTitle();
      const right = await openTab(d, 1);
      await type(right, "[R]");
      act(() => {
        leftProps.handleTitleEditStart();
      });
      act(() => {
        leftProps.setTitleDraft("meta");
      });
      await act(async () => {
        await leftProps.handleTitleSave();
      });
      const titleKey = kind === "codex" ? "name" : "title";
      expect(h.row![titleKey]).toBe("meta");
      expect(await save(d)).toBe(true);
      expect(bodyText(kind)).toBe("start.[R]");
    },
  );

  it.each(KINDS)(
    "%s: 本文を書いた保存の通知では、未保存の中央の版を進めない",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      await type(tab, "[T1]");
      const bodyKey = kind === "event" ? "detail" : "content";
      h.row = {
        ...h.row,
        [bodyKey]: kind === "snippet" ? "<p>peer.</p>" : pmDoc("peer."),
        version: 1,
      };
      act(() => {
        announcePersistedBinding(d.key, panelOrigin, {
          ...(d.key as object),
          loadedVersion: 1,
        } as LoadedEditorBinding);
      });
      expect(await save(d)).toBe(false);
      expect(bodyText(kind)).toBe("peer.");
    },
  );

  it("読込み中に届いた版は引き継がない（拒まれ、詳細欄の保存が残る）", async () => {
    const d = seed("snippet");
    const detail = await openDetail(d, { bodyEditable: true });
    const read = gate();
    h.holdRead = read.promise;
    const before = h.editors.length;
    render(pane(d));
    await sleep(80);
    // 待たせたのは中央の読込み。
    expect(h.holdRead).toBeNull();
    changeField(d, detail, "meta");
    await waitField(d, "meta");
    await sleep(60);
    // 詳細欄の保存が届いた時、中央はまだ本文を読み終えていない。
    expect(
      (h.editors[before] as TiptapEditor | undefined)?.state.doc.textContent ??
        "",
    ).toBe("");
    await act(async () => {
      read.open();
    });
    const tab = await editorAfter(before, "start.");
    await type(tab, "[T1]");
    expect(await save(d)).toBe(false);
    expect(h.row!.version).toBe(1);
    expect(bodyText("snippet")).toBe("start.");
  });

  it.each(KINDS)(
    "%s: 外の書込みで中央が古い時は引き継がず、外の本文は消えない",
    async (kind) => {
      const d = seed(kind);
      const tab = await openTab(d);
      await type(tab, "[T1]");
      const bodyKey = kind === "event" ? "detail" : "content";
      h.row = {
        ...h.row,
        [bodyKey]: kind === "snippet" ? "<p>outside.</p>" : pmDoc("outside."),
        version: 1,
      };
      // 詳細欄が外の版を読んだ後の、本文を運ばない保存。
      announcePersistedBinding(
        d.key,
        panelOrigin,
        {
          ...(d.key as object),
          loadedVersion: 2,
        } as LoadedEditorBinding,
        undefined,
        undefined,
        1,
      );
      h.row = { ...h.row, version: 2 };
      expect(await save(d)).toBe(false);
      expect(bodyText(kind)).toBe("outside.");
    },
  );

  it("codex: 詳細欄の本文の保存は印を持たず、要約の保存だけが保存前の版を知らせる", async () => {
    const d = seed("codex");
    const detail = await openDetail(d, { bodyEditable: true });
    const peer = watch(d.key);
    await type(detail.editor!, "[D]");
    await waitFor(() => expect(bodyText("codex")).toContain("[D]"), {
      timeout: 8_000,
    });
    await sleep(60);
    changeField(d, detail, "meta");
    await waitField(d, "meta");
    await sleep(60);
    peer.stop();
    expect(peer.seen).toEqual([
      { to: 1, from: undefined },
      { to: 2, from: 1 },
    ]);
  });

  it("snippet: 詳細欄の本文の保存は印を持たず、題の保存だけが保存前の版を知らせる", async () => {
    const d = seed("snippet");
    const detail = await openDetail(d, { bodyEditable: true });
    const peer = watch(d.key);
    await type(detail.editor!, "[D]");
    await waitFor(() => expect(bodyText("snippet")).toContain("[D]"), {
      timeout: 8_000,
    });
    await sleep(60);
    changeField(d, detail, "meta");
    await waitField(d, "meta");
    await sleep(60);
    peer.stop();
    expect(peer.seen).toEqual([
      { to: 1, from: undefined },
      { to: 2, from: 1 },
    ]);
  });

  it("snippet: 詳細欄が保存後の本文を持たない時は、題の下書きの版を進めない", async () => {
    const d = seed("snippet");
    const detail = await openDetail(d, { bodyEditable: true });
    changeField(d, detail, "meta");
    // 写しが届いていない（詳細欄の本文は古い）まま、本文の保存の通知が届く。
    h.row = { ...h.row, content: "<p>newer.</p>", version: 1 };
    useSnippetStore.setState({ entries: [h.row as unknown as Snippet] });
    act(() => {
      announcePersistedBinding(d.key, panelOrigin, {
        kind: "snippet",
        id: d.id,
        loadedVersion: 1,
      });
    });
    await sleep(2_600);
    expect(h.saves).toEqual([{ fields: ["title"], base: 0, ok: false }]);
    expect(bodyText("snippet")).toBe("newer.");
  });

  it("snippet: 相手が題を変えた保存では、題の下書きの版を進めない", async () => {
    const d = seed("snippet");
    const detail = await openDetail(d, { bodyEditable: true });
    changeField(d, detail, "meta");
    h.row = { ...h.row, title: "peer", version: 1 };
    useSnippetStore.setState({ entries: [h.row as unknown as Snippet] });
    act(() => {
      announcePersistedBinding(d.key, panelOrigin, {
        kind: "snippet",
        id: d.id,
        loadedVersion: 1,
      });
    });
    await sleep(2_600);
    expect(field(d)).toBe("peer");
  });

  it("codex: 中央が Phase の本文を未保存で開いている時に、詳細欄の Phase の要約を保存しても、中央の保存が通る", async () => {
    const d = seed("codex");
    h.sceneMetaPanelOpen = true;
    h.phase = {
      id: "phase-1",
      entryId: d.id,
      label: "P",
      anchorNodeId: "scene-1",
      summaryOverride: "s0",
      contentOverride: pmDoc("phase."),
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
    const phaseBody = () =>
      (
        JSON.parse(h.phase!.contentOverride as string) as {
          content: { content: { text: string }[] }[];
        }
      ).content[0]!.content[0]!.text;
    const before = h.editors.length;
    const pane = render(
      <EditorPane
        nodeId={d.id}
        contentType="codex"
        groupIndex={0}
        phaseIdOverride="phase-1"
        onFocus={() => {}}
      />,
    );
    const tab = await editorAfter(before, "phase.");
    expect(h.titles.at(-1)).toMatchObject({
      documentKey: { kind: "codex", id: d.id, phaseId: "phase-1" },
    });
    expect(pane.queryByTestId("scene-meta-panel")).toBeNull();
    const entry = h.row as unknown as CodexEntry;
    const view = render(
      <DetailsTab
        entry={entry}
        summaryOwner={{ projectId: entry.projectId, workspace: null }}
        draftContextModeRef={{ current: entry.contextMode }}
        summary=""
        onSummaryChange={() => {}}
        onContentChange={() => {}}
      />,
    );
    await editorAfter(before + 1, "phase.");
    await type(tab, "[T1]");
    act(() => {
      fireEvent.change(view.getByDisplayValue("s0"), {
        target: { value: "meta" },
      });
    });
    await waitFor(() => expect(h.phase!.summaryOverride).toBe("meta"), {
      timeout: 8_000,
    });
    await sleep(60);
    expect(tab.state.doc.textContent).toBe("phase.[T1]");
    expect(await save(d)).toBe(true);
    expect(phaseBody()).toBe("phase.[T1]");
    expect(h.phase!.summaryOverride).toBe("meta");
    expect(h.saves.every((x) => x.ok)).toBe(true);
    // 項目の版は変わらない。
    expect(h.row!.version).toBe(0);
  });
});

describe("段階の版は、中身と対応する時だけ持つ", { timeout: 40_000 }, () => {
  function seedPhaseRow() {
    const d = seed("codex");
    h.sceneMetaPanelOpen = true;
    h.inheritedPhase = null;
    h.overrides = [];
    h.phase = {
      id: "phase-1",
      entryId: d.id,
      label: "P",
      anchorNodeId: "scene-1",
      summaryOverride: "s0",
      contentOverride: pmDoc("phase."),
      contextModeOverride: null,
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    useTreeStore.setState({ activeSceneId: "scene-1" });
    useGlobalHistoryStore.getState().clear();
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
    return d;
  }

  const tab = () => {
    const entry = h.row as unknown as CodexEntry;
    return render(
      <DetailsTab
        entry={entry}
        summaryOwner={{ projectId: entry.projectId, workspace: null }}
        draftContextModeRef={{ current: entry.contextMode }}
        summary=""
        onSummaryChange={() => {}}
        onContentChange={() => {}}
      />,
    );
  };

  async function openCenter(d: Doc, text = "phase.") {
    const before = h.editors.length;
    render(
      <EditorPane
        nodeId={d.id}
        contentType="codex"
        groupIndex={0}
        phaseIdOverride="phase-1"
        onFocus={() => {}}
      />,
    );
    return editorAfter(before, text);
  }

  function typeSummary(view: ReturnType<typeof render>, value: string) {
    const box = view.getByDisplayValue(
      /^(s0|meta.*|outside)$/,
    ) as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(box, { target: { value } });
    });
  }

  /** 次の保存が確定した直後（読み直しの前）に、外が書く。 */
  function outsideRightAfterNextSave(patch: Record<string, unknown>) {
    h.afterPhaseSave = () => {
      h.phase = { ...h.phase, ...patch, version: Number(h.phase!.version) + 1 };
    };
  }

  async function summarySaveRuns(act_: () => void) {
    h.saves.length = 0;
    act_();
    await waitFor(() => expect(h.saves.length).toBeGreaterThan(0), {
      timeout: 8_000,
    });
    await sleep(80);
  }

  // 値が異なる時は書込み自体が来ない。帯が出た時点で未送信と下書きを確かめる。
  async function rejectsSummary(
    view: ReturnType<typeof render>,
    value = "meta",
  ) {
    const kept = { ...h.phase };
    h.saves.length = 0;
    typeSummary(view, value);
    await waitFor(
      () => expect(view.getByTestId("external-edit-keep")).toBeVisible(),
      { timeout: 8_000 },
    );
    expect(summaryValue(view)).toBe(value);
    expect(h.saves).toEqual([]);
    expect(h.phase).toEqual(kept);
  }

  const body = () => JSON.stringify(h.phase!.contentOverride);

  it("詳細欄の保存の直後に外が書いたら、詳細欄の次の保存は拒まれる", async () => {
    seedPhaseRow();
    const view = tab();
    await sleep(150);
    outsideRightAfterNextSave({ summaryOverride: "outside" });
    await summarySaveRuns(() => typeSummary(view, "meta"));
    await rejectsSummary(view, "meta2");
    expect(h.phase!.summaryOverride).toBe("outside");
  });

  it("詳細欄の保存の直後に外が書いた本文を、知らせを受けた中央が上書きしない", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    const view = tab();
    await sleep(150);
    outsideRightAfterNextSave({ contentOverride: pmDoc("phase. outside") });
    await summarySaveRuns(() => typeSummary(view, "meta"));
    await type(editor, "[T1]");
    expect(await save(d)).toBe(false);
    expect(body()).toContain("outside");
  });

  it("中央の保存の直後に外が書いた本文を、中央の次の保存が上書きしない", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    await type(editor, "[T1]");
    outsideRightAfterNextSave({ contentOverride: pmDoc("phase. outside") });
    expect(await save(d)).toBe(true);
    await sleep(80);
    await type(editor, "[T2]");
    expect(await save(d)).toBe(false);
    expect(body()).toContain("outside");
  });

  /** 画面の store も読み直した、外の書込み。 */
  function writeOutside(patch: Record<string, unknown>) {
    h.phase = { ...h.phase, ...patch, version: Number(h.phase!.version) + 1 };
    usePhaseStore.setState({
      phasesByEntry: {
        [String(h.phase.entryId)]: [h.phase as unknown as CodexEntryPhase],
      },
    });
  }

  const summaryValue = (view: ReturnType<typeof render>) =>
    (view.getByDisplayValue(/^(s0|meta.*|outside)$/) as HTMLTextAreaElement)
      .value;

  const preview = (d: Doc, phaseId: string | null) =>
    act(async () => {
      useCodexStore.getState().setPreviewPhase(d.id, phaseId);
      await sleep(60);
    });

  it("中央が本文を保存した版を、古い要約の詳細欄は取り込まない", async () => {
    const d = seedPhaseRow();
    const view = tab();
    await sleep(150);
    // 別の窓が要約を変える。この画面の中央は、その後の行を読んで開く。
    h.phase = { ...h.phase, summaryOverride: "outside", version: 1 };
    const editor = await openCenter(d);
    await type(editor, "[T1]");
    expect(await save(d)).toBe(true);
    await sleep(80);
    await rejectsSummary(view);
    expect(h.phase!.summaryOverride).toBe("outside");
  });

  it("詳細欄が要約を保存した版を、古い本文の中央は取り込まない", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    writeOutside({ contentOverride: pmDoc("phase. outside") });
    const view = tab();
    await sleep(150);
    await summarySaveRuns(() => typeSummary(view, "meta"));
    expect(h.phase!.summaryOverride).toBe("meta");
    await type(editor, "[T1]");
    expect(await save(d)).toBe(false);
    expect(body()).toContain("outside");
  });

  it("中央と詳細欄を並べて交互に打っても、どれも保存される", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    const view = tab();
    await sleep(150);
    for (const n of [1, 2, 3]) {
      await summarySaveRuns(() => typeSummary(view, `meta${n}`));
      expect(h.saves.every((x) => x.ok)).toBe(true);
      await type(editor, `[T${n}]`);
      expect(await save(d)).toBe(true);
      await sleep(80);
    }
    await summarySaveRuns(() => typeSummary(view, "meta4"));
    expect(h.saves.every((x) => x.ok)).toBe(true);
    expect(h.phase!.summaryOverride).toBe("meta4");
    expect(body()).toContain("[T3]");
  });

  it("プレビューの間に戻った要約は、閉じた時に欄にも出る", async () => {
    const d = seedPhaseRow();
    const view = tab();
    await sleep(150);
    await summarySaveRuns(() => typeSummary(view, "meta"));
    await preview(d, "__base__");
    await act(async () => {
      await useGlobalHistoryStore.getState().undo();
    });
    await preview(d, null);
    expect(h.phase!.summaryOverride).toBe("s0");
    expect(summaryValue(view)).toBe("s0");
  });

  it("保存できていない要約の下書きは、プレビューの往復で残り、外の値を上書きしない", async () => {
    const d = seedPhaseRow();
    const view = tab();
    await sleep(150);
    writeOutside({ summaryOverride: "outside" });
    await rejectsSummary(view);
    await preview(d, "__base__");
    await preview(d, null);
    expect(summaryValue(view)).toBe("meta");
    h.saves.length = 0;
    typeSummary(view, "meta2");
    await sleep(2_000);
    expect(h.phase!.summaryOverride).toBe("outside");
    expect(h.saves).toEqual([]);
  });

  it("未保存の中央は、本文を書いた相手の保存では版を進めない", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    await type(editor, "[T1]");
    h.phase = {
      ...h.phase,
      contentOverride: pmDoc("phase. outside"),
      version: 1,
    };
    const binding = { kind: "codex", id: d.id, phaseId: "phase-1" } as const;
    act(() => {
      announcePersistedBinding(
        binding,
        createEditorInstanceId("other"),
        { ...binding, loadedVersion: 1 },
        undefined,
        undefined,
        undefined,
        0,
      );
    });
    expect(await save(d)).toBe(false);
    expect(body()).toContain("outside");
  });

  it("打った直後にプレビューを開いて閉じても、打った要約が残って保存される", async () => {
    const d = seedPhaseRow();
    const view = tab();
    await sleep(150);
    await summarySaveRuns(() => {
      typeSummary(view, "meta");
      act(() => useCodexStore.getState().setPreviewPhase(d.id, "__base__"));
      act(() => useCodexStore.getState().setPreviewPhase(d.id, null));
      expect(summaryValue(view)).toBe("meta");
    });
    expect(h.saves.every((x) => x.ok)).toBe(true);
    expect(h.phase!.summaryOverride).toBe("meta");
    expect(summaryValue(view)).toBe("meta");
  });

  it("要約の保存の返事を待つ間に打ち足しても、中央も含めて全部保存される", async () => {
    const d = seedPhaseRow();
    const editor = await openCenter(d);
    const view = tab();
    await sleep(150);
    const reply = gate();
    h.holdReply = reply.promise;
    await summarySaveRuns(() => typeSummary(view, "meta1"));
    typeSummary(view, "meta2");
    await sleep(1_300);
    await act(async () => {
      reply.open();
      await sleep(1_600);
    });
    expect(h.saves.every((x) => x.ok)).toBe(true);
    expect(h.phase!.summaryOverride).toBe("meta2");
    await type(editor, "[T1]");
    expect(await save(d)).toBe(true);
    expect(body()).toContain("[T1]");
  });

  it("詳細欄の要約と本文を交互に打ち、中央を後から保存しても拒まれない", async () => {
    const d = seedPhaseRow();
    const before = h.editors.length;
    const view = tab();
    const detail = await editorAfter(before, "phase.");
    await sleep(150);
    const contentSaves = async (text: string) => {
      h.saves.length = 0;
      await type(detail, text);
      await waitFor(
        () =>
          expect(
            h.saves.some((x) => x.fields.includes("contentOverride")),
          ).toBe(true),
        { timeout: 8_000 },
      );
      await sleep(80);
      expect(h.saves.every((x) => x.ok)).toBe(true);
    };
    for (const n of [1, 2]) {
      await summarySaveRuns(() => typeSummary(view, `meta${n}`));
      expect(h.saves.every((x) => x.ok)).toBe(true);
      await contentSaves(`[D${n}]`);
    }
    expect(h.phase!.summaryOverride).toBe("meta2");
    expect(body()).toContain("[D2]");
    const editor = await openCenter(d, "phase.[D1][D2]");
    await type(editor, "[T1]");
    expect(await save(d)).toBe(true);
    expect(body()).toContain("[T1]");
    expect(body()).toContain("[D2]");
  });

  /** 項目の詳細欄（中央との本文の受け渡しを持つ実際の配線）を開く。 */
  async function openHost() {
    const view = render(<CodexHost />);
    await waitFor(
      () => expect(view.getByDisplayValue("s0")).toBeInTheDocument(),
      { timeout: 10_000 },
    );
    await sleep(150);
    return view;
  }

  /** 中央のタブ（項目の本文を持つと登録する。閉じると詳細欄が読み直す）。 */
  async function openClosableCenter(d: Doc, text = "phase.") {
    const before = h.editors.length;
    const view = render(pane(d, 0));
    const editor = await editorAfter(before, text);
    const close = () =>
      act(async () => {
        view.unmount();
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
    return { editor, close };
  }

  /** 別の窓の変更の後、中央で本文を保存する。 */
  async function saveCenterAfterOutside(summaryOverride: string) {
    const d = seedPhaseRow();
    const view = await openHost();
    act(() => writeOutside({ contextModeOverride: "hidden", summaryOverride }));
    const center = await openClosableCenter(d);
    await type(center.editor, "[T1]");
    expect(await save(d)).toBe(true);
    await sleep(80);
    return { d, view, center };
  }

  async function reachRejectedSummary() {
    const opened = await saveCenterAfterOutside("outside");
    await rejectsSummary(opened.view);
    return opened;
  }

  /**
   * 保持を選ぶ。書込みは非同期で、中央を閉じた後は 1 秒の debounce も挟むので、
   * 混んだ機械では下の固定の待ちの間に終わらないことがある。書かれた値は、
   * 呼び手が waitFor で待つ。
   */
  async function keepMine(view: ReturnType<typeof render>) {
    const button = await waitFor(() => view.getByTestId("external-edit-keep"), {
      timeout: 8_000,
    });
    await act(async () => {
      fireEvent.click(button);
      await new Promise((resolve) => setTimeout(resolve, 1_600));
    });
  }

  it("別の窓の書込みと中央の本文保存を挟んでも、同じ要約なら両方の変更を残して書く", async () => {
    const { view } = await saveCenterAfterOutside("s0");
    await summarySaveRuns(() => typeSummary(view, "meta"));
    expect(h.saves).toEqual([
      { fields: ["summaryOverride"], base: 2, ok: true },
    ]);
    expect(h.phase!.summaryOverride).toBe("meta");
    expect(h.phase!.contextModeOverride).toBe("hidden");
    expect(body()).toContain("[T1]");
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(summaryValue(view)).toBe("meta");
  });

  it("拒まれた要約は、段階の表示を往復すると帯が出て保存できる", async () => {
    const { d, view } = await reachRejectedSummary();
    await preview(d, "__base__");
    await preview(d, null);
    expect(summaryValue(view)).toBe("meta");
    typeSummary(view, "meta2");
    await keepMine(view);
    await waitFor(() => expect(h.phase!.summaryOverride).toBe("meta2"), {
      timeout: 10_000,
    });
    expect(summaryValue(view)).toBe("meta2");
    expect(body()).toContain("[T1]");
  });

  it("拒まれた要約は、中央を閉じても残り、段階の往復の後に保存できる", async () => {
    const { d, view, center } = await reachRejectedSummary();
    await center.close();
    expect(summaryValue(view)).toBe("meta");
    await preview(d, "__base__");
    await preview(d, null);
    expect(summaryValue(view)).toBe("meta");
    typeSummary(view, "meta2");
    await keepMine(view);
    await waitFor(() => expect(h.phase!.summaryOverride).toBe("meta2"), {
      timeout: 10_000,
    });
    expect(body()).toContain("[T1]");
  });

  it("拒まれた要約は、詳細欄を閉じて開き直しても戻り、保存できる", async () => {
    const { view } = await reachRejectedSummary();
    await act(async () => {
      view.unmount();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const again = render(<CodexHost />);
    await waitFor(() => expect(summaryValue(again)).toBe("meta"), {
      timeout: 8_000,
    });
    await keepMine(again);
    await waitFor(() => expect(h.phase!.summaryOverride).toBe("meta"), {
      timeout: 10_000,
    });
    expect(body()).toContain("[T1]");
  });

  it.each([
    ["打ちかけ", false],
    ["変換中", true],
  ])(
    "中央を閉じた時の読み直しは、%sの要約を消さない",
    async (_label, composing) => {
      const d = seedPhaseRow();
      const view = await openHost();
      const center = await openClosableCenter(d);
      await type(center.editor, "[T1]");
      expect(await save(d)).toBe(true);
      await sleep(80);
      h.saves.length = 0;
      const box = view.getByDisplayValue("s0") as HTMLTextAreaElement;
      if (composing) act(() => void fireEvent.compositionStart(box));
      typeSummary(view, "meta");
      await center.close();
      expect(box.isConnected).toBe(true);
      expect(box.value).toBe("meta");
      if (composing) act(() => void fireEvent.compositionEnd(box));
      await sleep(1_600);
      expect(h.saves.every((x) => x.ok)).toBe(true);
      expect(h.phase!.summaryOverride).toBe("meta");
      expect(summaryValue(view)).toBe("meta");
    },
  );

  describe("独自項目の書込みの後の保存", () => {
    afterEach(() => {
      usePhaseStore.getState().resetForProject();
      useGlobalHistoryStore.getState().clear();
      h.overrides = [];
    });

    const override = (value: string) =>
      act(async () => {
        await usePhaseStore
          .getState()
          .upsertDetailOverride("phase-1", "def-1", value);
      });

    const removeOverride = () =>
      act(async () => {
        await usePhaseStore.getState().deleteDetailOverride("phase-1", "def-1");
      });

    const replay = (direction: "undo" | "redo") =>
      act(async () => {
        await useGlobalHistoryStore.getState()[direction]();
      });

    async function openFields() {
      const d = seedPhaseRow();
      const view = tab();
      await sleep(150);
      return { d, view };
    }

    async function savesSummary(
      view: ReturnType<typeof render>,
      value: string,
    ) {
      await summarySaveRuns(() => typeSummary(view, value));
      expect(h.saves.every((x) => x.ok)).toBe(true);
      expect(h.phase!.summaryOverride).toBe(value);
    }

    it("独自項目を 2 回変えた後に打った要約が保存される", async () => {
      const { view } = await openFields();
      await override("一");
      await override("二");
      await savesSummary(view, "meta");
    });

    it("独自項目を変えた後に打った詳細欄の本文が保存される", async () => {
      seedPhaseRow();
      const before = h.editors.length;
      tab();
      const editor = await editorAfter(before, "phase.");
      await override("一");
      await type(editor, "[D]");
      await waitFor(() => expect(body()).toContain("[D]"), {
        timeout: 8_000,
      });
    });

    it.each([
      ["追加を取り消した後", [], () => replay("undo")],
      [
        "追加をやり直した後",
        ["一"],
        async () => {
          await replay("undo");
          await replay("redo");
        },
      ],
      ["削除した後", [], () => removeOverride()],
      [
        "削除を取り消した後",
        ["一"],
        async () => {
          await removeOverride();
          await replay("undo");
        },
      ],
      [
        "削除を取り消してやり直した後",
        [],
        async () => {
          await removeOverride();
          await replay("undo");
          await replay("redo");
        },
      ],
    ])(
      "独自項目の%sに打った要約が保存される",
      async (_name, values, operate) => {
        const { view } = await openFields();
        await override("一");
        await operate();
        expect(h.overrides.map((o) => o.value)).toEqual(values);
        await savesSummary(view, "meta");
      },
    );

    it("独自項目を変えた後に中央で保存しても、詳細欄の要約が保存される", async () => {
      const { d, view } = await openFields();
      await override("一");
      const editor = await openCenter(d);
      await type(editor, "[T1]");
      expect(await save(d)).toBe(true);
      await sleep(80);
      await savesSummary(view, "meta");
      expect(body()).toContain("[T1]");
    });

    it("中央が本文を保存した後に独自項目を挟んでも、詳細欄の要約が保存される", async () => {
      const { d, view } = await openFields();
      const editor = await openCenter(d);
      await type(editor, "[T1]");
      expect(await save(d)).toBe(true);
      await sleep(80);
      await override("一");
      await savesSummary(view, "meta");
      expect(body()).toContain("[T1]");
    });

    it.each([
      ["打ちかけの", true],
      ["保存済みの", false],
    ])(
      "中央で開いた%s段階の本文は、独自項目の後も保存される",
      async (_name, unsaved) => {
        const d = seedPhaseRow();
        const editor = await openCenter(d);
        if (unsaved) await type(editor, "[T1]");
        await override("一");
        await type(editor, "[T2]");
        expect(await save(d)).toBe(true);
        expect(body()).toContain(unsaved ? "[T1]" : "phase.");
        expect(body()).toContain("[T2]");
      },
    );

    it("中央が古い本文を持つ時は、独自項目の後も版を進めず、外の本文を残す", async () => {
      const d = seedPhaseRow();
      const editor = await openCenter(d);
      writeOutside({ contentOverride: pmDoc("phase. outside") });
      await override("一");
      await type(editor, "[T1]");
      expect(await save(d)).toBe(false);
      expect(body()).toContain("outside");
      expect(body()).not.toContain("[T1]");
    });

    describe.each(["前", "後"])("独自項目の書込みの%sに外が変更", (when) => {
      it.each([
        ["要約", { summaryOverride: "outside" }],
        ["本文", { contentOverride: pmDoc("outside") }],
        ["AI への出し方", { contextModeOverride: "hidden" }],
      ] as const)("外の%sを上書きしない", async (_, patch) => {
        const { view } = await openFields();
        if (when === "前") writeOutside(patch);
        await override("一");
        if (when === "後") writeOutside(patch);
        if ("summaryOverride" in patch) {
          await rejectsSummary(view);
        } else {
          await savesSummary(view, "meta");
          expect(h.saves).toEqual([
            { fields: ["summaryOverride"], base: 2, ok: true },
          ]);
        }
        expect(h.phase).toMatchObject(patch);
        expect(h.overrides.map((o) => o.value)).toEqual(["一"]);
      });
    });

    it("自分の保存の直後に外が書いた欄は、独自項目の後も拒まれる", async () => {
      const { view } = await openFields();
      outsideRightAfterNextSave({ summaryOverride: "outside" });
      await summarySaveRuns(() => typeSummary(view, "meta"));
      await override("一");
      await rejectsSummary(view, "meta2");
      expect(h.phase!.summaryOverride).toBe("outside");
    });
  });
});
