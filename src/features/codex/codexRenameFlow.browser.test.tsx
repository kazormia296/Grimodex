/**
 * Codex 項目の改名の波及（名前の保存 → 詳細欄・中央の未保存の保存 → prepare → 確認画面 →
 * codex_rename_apply → 開いている面への通知）の後も、詳細欄・中央の保存が通り続ける。
 *
 * 実物：CodexManagementPanel、EditorPane、CodexDetailContent、DetailsTab、
 * RenamePropagationDialog、renameEngine、store、api、useAutoSave、実 Chromium の幅。
 * 偽物：native の IPC だけ。版の一致を見る codex_update と、native の domain_writes.rs と
 * browser-mock.ts の版の進め方を写した codex_rename_apply／codex_rename_undo。
 *
 * 足場は codexWideDetailBody.browser.test.tsx（同じ書き方）。幅は広い（1200px 以上は
 * 中央が本文を書き、詳細欄の本文欄は隠れる）と狭い（詳細欄が本文を書く）の両方を見る。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import {
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";
import {
  focusSummaryEnd,
  isSummaryEditable,
  summaryText,
  isSummaryEditorDom,
} from "./components/summaryField.testSupport";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { toast } from "sonner";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  row: null as null | Record<string, unknown>,
  other: null as null | Record<string, unknown>,
  /** native の IPC に届いた書込みの記録（失敗は ok:false）。 */
  log: [] as Record<string, unknown>[],
  seq: 0,
  /** 中央（EditorPane）が文書を読んだ回数。 */
  loads: 0,
  /** これを超える読込みは返さない（止まらない再読込でも、試験が終わらない代わりに赤になる）。 */
  loadCap: 30,
}));

const ev = (name: string, data: Record<string, unknown> = {}) => {
  h.log.push({ ev: name, ...data });
};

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
import { useCodexStore } from "./codexStore";
import type { CodexEntry } from "./api";
import { codexEntries } from "@/db/schema";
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
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";

const PROJECT_ID = "project-1";
const WIDE = 1400;
const NARROW = 800;
const OLD = "Alice";
const NEW = "Bobby";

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

/** native の sort key（domain_writes.rs の codex_rename_update_sort_key と browser-mock.ts）。 */
const renameSortKey = (u: { kind: string; refId: string }) => {
  switch (u.kind) {
    case "codex-summary":
      return `codex-entry:${u.refId}:/summary`;
    case "codex-content":
      return `codex-entry:${u.refId}:/content`;
    case "codex-notes":
      return `codex-entry:${u.refId}:/notes`;
    default:
      throw new Error(`fake: unsupported rename kind '${u.kind}'`);
  }
};

interface RenameUpdate {
  kind: string;
  refId: string;
  detailDefinitionId: string | null;
  baseVersion: number;
  value: string;
}

/**
 * native（domain_writes.rs の apply_codex_rename_updates_in_tx）と
 * browser-mock.ts（applyBrowserCodexRenameUpdates）の写し：
 *  - sort key 順に処理する
 *  - 同じ項目（codex-entry 集約）は update 1 件ごとに版を +1 する
 *  - 同じ集約の 2 件目以降は、最初の baseVersion と一致が必須
 *  - versions は payload の index 順、応答の version は versions の最後の要素
 *  - どれかが失敗したら全体を巻き戻す（draft に書き、成功した時だけ移す）
 * 失敗の message は native と同じ `CODEX_RENAME_VERSION_MISMATCH: …`。
 */
function renameFake(
  cmd: "codex_rename_apply" | "codex_rename_undo",
  payload: {
    projectId: string;
    entryId?: string;
    eventSummary?: string;
    updates: RenameUpdate[];
    eventUid: string;
    undoJournalId: string | null;
  },
) {
  const dbVersion = Number(h.row!.version);
  const summary = {
    updates: payload.updates.map((u) => ({
      kind: u.kind,
      refId: u.refId,
      base: u.baseVersion,
    })),
    applied: payload.eventSummary && JSON.parse(payload.eventSummary).applied,
    dbVersion,
  };
  try {
    const drafts = new Map([[h.row!.id, { ...h.row! }]]);
    if (h.other) drafts.set(h.other.id, { ...h.other });
    const aggregate = new Map<string, { initial: number; current: number }>();
    const versions: unknown[] = Array(payload.updates.length);
    const ordered = payload.updates
      .map((update, index) => ({ index, update, key: renameSortKey(update) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { index, update } of ordered) {
      const draft = drafts.get(update.refId);
      if (!draft) {
        throw new Error(
          `CODEX_RENAME_VERSION_MISMATCH: target '${update.refId}' is missing, outside project '${payload.projectId}'`,
        );
      }
      const aggregateKey = `codex-entry:${update.refId}`;
      const previous = aggregate.get(aggregateKey);
      if (previous && previous.initial !== update.baseVersion) {
        throw new Error(
          `CODEX_RENAME_VERSION_MISMATCH: target '${update.refId}' supplied inconsistent base versions`,
        );
      }
      const expected = previous?.current ?? update.baseVersion;
      const next = expected + 1;
      aggregate.set(aggregateKey, {
        initial: previous?.initial ?? update.baseVersion,
        current: next,
      });
      if (Number(draft.version) !== expected) {
        throw new Error(
          `CODEX_RENAME_VERSION_MISMATCH: target '${update.refId}' is missing, outside project '${payload.projectId}', or expected version ${expected} is stale`,
        );
      }
      const column =
        update.kind === "codex-summary"
          ? "summary"
          : update.kind === "codex-content"
            ? "content"
            : "notes";
      draft[column] = update.value;
      draft.version = next;
      versions[index] = {
        kind: update.kind,
        refId: update.refId,
        detailDefinitionId: update.detailDefinitionId,
        version: next,
        baseVersion: expected,
      };
    }
    h.row = drafts.get(h.row!.id)!;
    if (h.other) h.other = drafts.get(h.other.id)!;
    ev(cmd, { ...summary, ok: true, finalVersion: h.row.version });
    h.seq += 1;
    return {
      ok: true,
      value: {
        entityId: payload.entryId ?? h.row.id,
        version: (versions.at(-1) as { version: number }).version,
        versions,
        changeEventUid: payload.eventUid,
        undoJournalId: payload.undoJournalId ?? `rename-undo-${h.seq}`,
        maintenanceTransactionId: `rename-tx-${h.seq}`,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ev(cmd, { ...summary, ok: false, error: message });
    return { ok: false, error: message };
  }
}

function installBridge() {
  const columns = Object.entries(getTableColumns(codexEntries));
  const columnKeyByName = new Map(
    columns.map(([key, column]) => [column.name, key]),
  );
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: Record<string, unknown>;
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: PROJECT_ID }] } };
        }
        if (/from "codex_entries"/.test(sql) && h.row) {
          const entries = h.other ? [h.row, h.other] : [h.row];
          if (columns.every(([, column]) => sql.includes(`"${column.name}"`))) {
            const rows = entries
              .filter(
                (entry) =>
                  !sql.includes('"id" = ?') || args?.params?.includes(entry.id),
              )
              .map((entry) => {
                const row: Record<string, unknown> = {};
                for (const [key, column] of columns) {
                  row[column.name] = entry[key] ?? null;
                }
                return row;
              });
            return { ok: true, value: { rows } };
          }
          // 列を絞った問い合わせ（listCodexEntriesForRename／listCodexMatchTargets）。
          // select 句の列の順どおりの object を返す（client.ts は Object.values で位置対応）。
          const head = /^select (.+?) from "codex_entries"/s.exec(sql);
          const where = sql.split(" where ")[1] ?? "";
          const projectScoped = /^("codex_entries"\.)?"project_id" = \?$/.test(
            where.trim(),
          );
          if (head && projectScoped) {
            const names = [...head[1]!.matchAll(/"([a-z_]+)"(?!\.)/g)].map(
              (m) => m[1]!,
            );
            const rows = entries.map((entry) => {
              const row: Record<string, unknown> = {};
              for (const name of names) {
                const key = columnKeyByName.get(name);
                row[name] = key && key in entry ? entry[key] : null;
              }
              return row;
            });
            return { ok: true, value: { rows } };
          }
        }
        return { ok: true, value: { rows: [] } };
      }
      if (cmd === "timelapse_append_batch") {
        h.seq += 1;
        return { ok: true, value: { tailSequence: h.seq } };
      }
      if (cmd === "codex_update") {
        const payload = args!.payload as {
          content?: string;
          summary?: string;
          notes?: string;
          name?: string;
          contextMode?: string;
          readings?: string;
          baseVersion?: number;
        };
        const version = Number(h.row!.version);
        const ok = Number(payload.baseVersion) === version;
        const fields = (
          ["content", "summary", "notes", "name", "readings"] as const
        ).filter((key) => payload[key] !== undefined);
        ev("codex_update", {
          fields,
          base: payload.baseVersion,
          dbVersion: version,
          ok,
          ...(payload.content !== undefined
            ? { content: textOf(payload.content) }
            : {}),
          ...(payload.summary !== undefined
            ? { summary: payload.summary }
            : {}),
          ...(payload.name !== undefined ? { name: payload.name } : {}),
        });
        if (!ok) {
          return {
            ok: false,
            error: `version conflict: expected ${payload.baseVersion} but database has ${version}`,
          };
        }
        h.row = {
          ...h.row,
          ...(payload.content !== undefined
            ? { content: payload.content }
            : {}),
          ...(payload.summary !== undefined
            ? { summary: payload.summary }
            : {}),
          ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.readings !== undefined
            ? { readings: payload.readings }
            : {}),
          ...(payload.contextMode !== undefined
            ? { contextMode: payload.contextMode }
            : {}),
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
      if (cmd === "codex_rename_apply" || cmd === "codex_rename_undo") {
        return renameFake(
          cmd,
          args!.payload as Parameters<typeof renameFake>[1],
        );
      }
      return { ok: true, value: null };
    },
  };
}

let counter = 0;

interface SetupOptions {
  name?: string;
  content?: string;
  summary?: string;
  otherSummary?: string;
  /** メモの文（doc で包んで保存する）。省略は null。 */
  notes?: string;
}

async function setup(width: number, options: SetupOptions = {}) {
  counter += 1;
  const stamp = "2026-01-01T00:00:00.000Z";
  const row = {
    id: `codex-rename-flow-${counter}`,
    projectId: PROJECT_ID,
    type: "character",
    name: options.name ?? OLD,
    summary: options.summary ?? "",
    content: doc(options.content ?? `start. ${OLD}`),
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: options.notes !== undefined ? doc(options.notes) : null,
    parentId: null,
    version: 0,
    createdAt: stamp,
    updatedAt: stamp,
  };
  h.row = row;
  h.other =
    options.otherSummary === undefined
      ? null
      : {
          ...row,
          id: `${row.id}-other`,
          name: "Other",
          summary: options.otherSummary,
        };
  h.editors.length = 0;
  h.log.length = 0;
  h.loads = 0;
  installBridge();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/rename-flow.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  usePhaseStore.getState().resetForProject();
  // 実アプリでは project を開いた時点で tree の projectId が入っている。空のままだと、適用の後の
  // tree の再読込が中央の読込みの依存を変えて、中央が（足場の都合で）読み直される。
  useTreeStore.setState({ projectId: PROJECT_ID, activeSceneId: undefined });
  useRenamePropagationStore.getState().close();
  useCodexStore.setState({
    entries: (h.other ? [row, h.other] : [row]) as unknown as CodexEntry[],
    selectedEntry: row as unknown as CodexEntry,
  });

  const view = render(
    <div data-testid="host" style={{ width, height: 700, display: "flex" }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <CodexManagementPanel />
      </div>
    </div>,
  );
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
  const nameField = () =>
    view.getByTestId("codex-detail-name") as HTMLTextAreaElement;
  const summaryField = () => view.getByTestId("codex-detail-summary");

  return {
    view,
    id: row.id,
    central,
    detail,
    centralReady,
    detailReady,
    typeAtEnd,
    nameField,
    summaryField,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** 名前の欄を新名にして確定する（blur）。 */
async function commitName(s: Setup, name: string) {
  await userEvent.click(s.nameField());
  await userEvent.fill(s.nameField(), name);
  await userEvent.tab();
}

/** 確認画面（store の pending）が出るのを待つ。出なければ false。 */
async function waitDialog(timeoutMs: number) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (useRenamePropagationStore.getState().pending) return true;
    await sleep(25);
  }
  return false;
}

/**
 * 確認画面の「適用」を押し、閉じるのを待つ。戻り値は、製品が確認画面を閉じたか
 * （閉じなければ続きの入力のために強制的に閉じてから false を返す）。
 */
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

/** native に拒まれた書込み（版の不一致）。 */
const rejectedWrites = () => h.log.filter((e) => e.ok === false);
const renameApplyCalls = () =>
  h.log.filter((e) => e.ev === "codex_rename_apply");
/** 失敗の時に原因を読めるよう、記録を message に付ける。 */
const logOf = () => JSON.stringify(h.log);

function spyToasts() {
  return {
    error: vi.spyOn(toast, "error"),
    warning: vi.spyOn(toast, "warning"),
  };
}

/**
 * toast.error の呼び出し。広い表示は付箋の一覧を読み、この足場の偽物（native の IPC だけ）では
 * 読めないので、その通知だけは改名と関係が無く、数えない。
 */
const errorToasts = (spies: ReturnType<typeof spyToasts>) =>
  spies.error.mock.calls.filter(
    (call) => call[0] !== "付箋を読み込めませんでした",
  );

/** 保存の拒否も、toast.error もなく終わった。 */
function expectCleanRun(spies: ReturnType<typeof spyToasts>) {
  expect(rejectedWrites(), logOf()).toEqual([]);
  expect(errorToasts(spies), logOf()).toEqual([]);
}

const expectDb = (text: string, timeout = 12_000) =>
  waitFor(() => expect(dbText(), logOf()).toBe(text), { timeout });

afterEach(async () => {
  vi.restoreAllMocks();
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 100));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.setState({ conflicts: [] });
  useCodexStore.setState({ entries: [], selectedEntry: null });
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState({ activeSceneId: undefined });
  useFocusedContentEditorStore.getState().setCurrent(null, null);
  useRenamePropagationStore.getState().close();
  useGlobalHistoryStore.getState().clear();
  delete (window as unknown as { grimodex?: unknown }).grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

/** 中央の自動保存の間隔を変える（settings の cache だけ）。 */
async function withCentralAutoSaveDelay(ms: string, run: () => Promise<void>) {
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

it.each(["適用", "取り消し", "やり直し", "編集中の取り消し"])(
  "改名後の概要の表示と次の保存（%s）",
  async (stage) => {
    const s = await setup(NARROW, {
      summary: `${OLD} met`,
      notes: `note ${OLD}`,
    });
    const writes = () =>
      h.log.filter((e) => e.ev === "codex_update" && e.summary !== undefined);
    const banner = () => s.view.queryByTestId("external-edit-conflict");
    const check = async (name: string) => {
      const expected = `${name} met`;
      await waitFor(() => expect(summaryText(s.summaryField())).toBe(expected));
      expect(summaryDisplay(h.row!.summary as string)).toBe(expected);
      expect(banner()).toBeNull();
      expect(writes()).toHaveLength(0);
    };
    const append = async () => {
      focusSummaryEnd(s.summaryField());
      await userEvent.keyboard("X");
    };
    await s.detailReady(`start. ${OLD}`);
    await commitName(s, NEW);
    expect(await waitDialog(8_000), logOf()).toBe(true);
    expect(await pressApply(), logOf()).toBe(true);
    await check(NEW);
    if (stage !== "適用") {
      if (stage === "編集中の取り消し") await append();
      await act(async () => {
        await useGlobalHistoryStore.getState().undo();
      });
      if (stage === "編集中の取り消し") {
        await waitFor(() => expect(banner()).toBeVisible());
        await new Promise((resolve) => setTimeout(resolve, 1200));
        expect(summaryText(s.summaryField())).toBe(`${NEW} metX`);
        expect(writes()).toHaveLength(0);
        await userEvent.click(s.view.getByTestId("external-edit-reload"));
      }
      await check(OLD);
      if (stage === "やり直し") {
        await act(async () => {
          await useGlobalHistoryStore.getState().redo();
        });
        await check(NEW);
      }
    }
    const next = summaryDisplay(h.row!.summary as string) + "X";
    await append();
    await waitFor(
      () => expect(summaryDisplay(h.row!.summary as string)).toBe(next),
      { timeout: 8000 },
    );
    expect(writes().map((e) => e.summary)).toEqual([summaryDocFromPlain(next)]);
    expect(banner()).toBeNull();
  },
  T,
);

const savedSummary = `{ "type": "doc", "content": [
  { "type": "paragraph", "content": [
    { "type": "text", "text": "😀 Al", "marks": [{ "type": "authorship", "attrs": { "source": "ai", "originalLength": 9007199254740993 } }] },
    { "text": "ice / Alice", "type": "text", "marks": [{ "type": "authorship", "attrs": { "source": "human", "originalLength": 1.0 } }] },
    { "type": "hardBreak" },
    { "type": "text", "text": "Alice" }
  ] },
  { "type": "paragraph" },
  { "type": "paragraph", "content": [{ "type": "text", "text": "Alice の友人", "marks": [{ "type": "authorship", "attrs": { "source": "unknown" } }] }] }
] }`;
const renamedSummary =
  '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 ","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"text":" / ","type":"text","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"hardBreak"},{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice の友人","marks":[{"type":"authorship","attrs":{"source":"unknown"}}]}]}]}';

async function openRename(s: Setup, count: number) {
  await commitName(s, NEW);
  expect(await waitDialog(8_000), logOf()).toBe(true);
  const dialog = within(await s.view.findByRole("dialog"));
  const apply = await dialog.findByRole("button", {
    name: i18next.t("codex.rename.applyButton", { count }),
  });
  const checked = dialog.getAllByRole("checkbox", { checked: true });
  expect(checked).toHaveLength(count);
  return { apply, checked };
}

it.each(["読み取り専用", "編集可能"])(
  "改名の後、概要の欄の文と保存値が一致する（%s）",
  async (mode) => {
    const spies = spyToasts();
    const editable = mode === "編集可能";
    const numbers = (value: string) =>
      editable
        ? value.replaceAll("9007199254740993", "5").replaceAll("1.0", "1")
        : value;
    const saved = numbers(savedSummary);
    const renamed = numbers(renamedSummary);
    const s = await setup(NARROW, { content: "start.", summary: saved });
    await s.detailReady("start.");
    const { checked } = await openRename(s, 4);
    await userEvent.click(checked[3]!);
    expect(await pressApply(), logOf()).toBe(true);
    const next = "😀 Bobby / Bobby\nBobby\n\nAlice の友人";
    const check = async (raw: string, text: string) => {
      expect(h.row!.summary).toBe(raw);
      await waitFor(() => expect(summaryText(s.summaryField())).toBe(text));
      expect(isSummaryEditable(s.summaryField())).toBe(editable);
    };
    await check(renamed, next);
    await act(async () => {
      await useGlobalHistoryStore.getState().undo();
    });
    await check(saved, "😀 Alice / Alice\nAlice\n\nAlice の友人");
    await act(async () => {
      await useGlobalHistoryStore.getState().redo();
    });
    await check(renamed, next);
    if (editable) {
      focusSummaryEnd(s.summaryField());
      await userEvent.keyboard("X");
      await waitFor(
        () => expect(summaryDisplay(h.row!.summary as string)).toBe(`${next}X`),
        { timeout: 8_000 },
      );
    }
    expectCleanRun(spies);
  },
  T,
);

it(
  "段落でない親の概要は値と版を保ち、別の概要だけを改名する",
  async () => {
    const spies = spyToasts();
    const held =
      '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]}]}';
    const s = await setup(NARROW, {
      content: "start.",
      summary: held,
      otherSummary: savedSummary,
    });
    await s.detailReady("start.");
    const { checked } = await openRename(s, 5);
    await userEvent.click(checked[4]!);
    const version = h.row!.version;
    expect(h.row).toMatchObject({ name: NEW, summary: held });
    expect(await pressApply(), logOf()).toBe(true);
    expect(renameApplyCalls()).toMatchObject([
      {
        applied: 3,
        updates: [{ kind: "codex-summary", refId: h.other!.id }],
      },
    ]);
    const notice = i18next.t("codex.rename.summaryLeftUnchanged", {
      titles: NEW,
    });
    expect(notice).toContain(NEW);
    const check = (value: string) => {
      expect(h.row).toMatchObject({ summary: held, version });
      expect(h.other!.summary).toBe(value);
      expect(errorToasts(spies)).toEqual([[notice]]);
    };
    check(renamedSummary);
    await act(async () => {
      await useGlobalHistoryStore.getState().undo();
    });
    check(savedSummary);
    await act(async () => {
      await useGlobalHistoryStore.getState().redo();
    });
    check(renamedSummary);
    expect(rejectedWrites()).toEqual([]);
  },
  T,
);

it(
  "数を元の表記で書けない時は、送る前に止まる",
  async () => {
    const spies = spyToasts();
    const summary =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice / "},{"type":"text","text":"memo","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":1.0000000000000001}}]}]}]}';
    const s = await setup(NARROW, { summary });
    await s.detailReady(`start. ${OLD}`);
    const content = h.row!.content;
    const { apply } = await openRename(s, 2);
    expect(h.row!.name).toBe(NEW);
    const history = useGlobalHistoryStore.getState().past.length;
    const json = JSON as { rawJSON?: unknown };
    const raw = json.rawJSON;
    try {
      json.rawJSON = undefined;
      await userEvent.click(apply);
      await waitFor(() =>
        expect(useRenamePropagationStore.getState().isApplying).toBe(false),
      );
    } finally {
      json.rawJSON = raw;
    }
    expect(renameApplyCalls()).toHaveLength(0);
    expect(h.row).toMatchObject({ name: NEW, summary, content });
    expect(useGlobalHistoryStore.getState().past).toHaveLength(history);
    expect(s.view.getByRole("dialog")).toBeVisible();
    expect(errorToasts(spies)).toEqual([
      [i18next.t("codex.rename.applyFailed")],
    ]);
  },
  T,
);

describe("改名の波及の後の保存", () => {
  it(
    "T1 狭い表示・保存済み：適用の後に詳細欄へ打っても保存が通る",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      expect(await pressApply(), logOf()).toBe(true);
      expect(h.row!.name).toBe(NEW);
      expect(dbText()).toBe(`start. ${NEW}`);

      await s.typeAtEnd(s.detail()!, " (X)");
      await expectDb(`start. ${NEW} (X)`);
      await s.typeAtEnd(s.detail()!, " (Y)");
      await expectDb(`start. ${NEW} (X) (Y)`);
      expect(s.detail()!.state.doc.textContent).toBe(`start. ${NEW} (X) (Y)`);
      expect(h.row!.name).toBe(NEW);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "S2 広い表示・中央が保存済み：適用の後も中央へ打てて保存が通る",
    async () => {
      const spies = spyToasts();
      const s = await setup(WIDE);
      await s.centralReady(`start. ${OLD}`);
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      expect(await pressApply(), logOf()).toBe(true);
      expect(dbText()).toBe(`start. ${NEW}`);
      await waitFor(() => {
        expect(s.central()?.isEditable).toBe(true);
        expect(s.central()!.state.doc.textContent).toBe(`start. ${NEW}`);
      });

      await s.typeAtEnd(s.central()!, " (X)");
      await expectDb(`start. ${NEW} (X)`);
      await s.typeAtEnd(s.central()!, " (Y)");
      await expectDb(`start. ${NEW} (X) (Y)`);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "T2 狭い表示・本文が未保存：打った直後に名前確定→すぐ適用しても、打った文が残る",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await s.typeAtEnd(s.detail()!, " (D)");
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      expect(await pressApply(), logOf()).toBe(true);

      expect(h.row!.name).toBe(NEW);
      expect(dbText(), logOf()).toBe(`start. ${NEW} (D)`);
      expect(s.detail()!.state.doc.textContent).toBe(`start. ${NEW} (D)`);
      // 適用の後の自動保存（2 秒）も拒まれず、さらに打てる。
      await sleep(2_600);
      expect(dbText()).toBe(`start. ${NEW} (D)`);
      await s.typeAtEnd(s.detail()!, " (Z)");
      await expectDb(`start. ${NEW} (D) (Z)`);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "T3 狭い表示・確認画面を 2.6 秒開いてから適用：成功し、その後も保存が通る",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await s.typeAtEnd(s.detail()!, " (D)");
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      await sleep(2_600);
      expect(await pressApply(), logOf()).toBe(true);
      expect(dbText(), logOf()).toBe(`start. ${NEW} (D)`);

      await s.typeAtEnd(s.detail()!, " (Z)");
      await expectDb(`start. ${NEW} (D) (Z)`);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "T3b 狭い表示・確認画面が開いた後に DB の版が外から進んだ：toast.error を出して確認画面を閉じ、何も書き換えない",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await s.typeAtEnd(s.detail()!, " (D)");
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      // 外から版だけが進む（確認画面の準備時の版が古くなる）。
      h.row = { ...h.row, version: Number(h.row!.version) + 1 };
      const before = dbText();

      const closed = await pressApply();
      // 準備時の版が古いので、押し直しても同じ失敗になる。確認画面は閉じる。
      expect(closed, logOf()).toBe(true);
      expect(renameApplyCalls()).toHaveLength(1);
      expect(renameApplyCalls()[0]!.ok).toBe(false);
      const message = i18next.t("codex.rename.applyStale");
      expect(message).not.toBe("codex.rename.applyStale");
      expect(errorToasts(spies), logOf()).toEqual([[message]]);
      // 何も書き換えていない（本文は旧名のまま）。
      expect(dbText()).toBe(before);
      expect(dbText()).toContain(OLD);
      expect(dbText()).not.toContain(NEW);
    },
    T,
  );

  it(
    "T4 広い表示・中央が未保存：名前の保存の後も中央が編集でき、適用の後も保存が通る",
    async () => {
      await withCentralAutoSaveDelay("8000", async () => {
        const spies = spyToasts();
        const s = await setup(WIDE);
        await s.centralReady(`start. ${OLD}`);
        await s.typeAtEnd(s.central()!, " (P)");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);

        await waitFor(() => {
          expect(s.central()?.isEditable).toBe(true);
          expect(s.central()!.state.doc.textContent).toBe(`start. ${NEW} (P)`);
        });
        expect(h.row!.name).toBe(NEW);
        expect(dbText(), logOf()).toBe(`start. ${NEW} (P)`);

        await s.typeAtEnd(s.central()!, " (Q)");
        await expectDb(`start. ${NEW} (P) (Q)`);
        expectCleanRun(spies);
      });
    },
    T,
  );

  it(
    "T5 広い表示・要約と中央が両方未保存：要約・中央・DB の最終値が残る",
    async () => {
      await withCentralAutoSaveDelay("8000", async () => {
        const spies = spyToasts();
        const s = await setup(WIDE);
        await s.centralReady(`start. ${OLD}`);
        focusSummaryEnd(s.summaryField());
        await userEvent.keyboard(`${OLD} met`);
        await s.typeAtEnd(s.central()!, " (C)");
        await commitName(s, NEW);
        expect(await waitDialog(8_000), logOf()).toBe(true);
        expect(await pressApply(), logOf()).toBe(true);

        await waitFor(
          () => {
            expect(s.central()?.isEditable).toBe(true);
            expect(s.central()!.state.doc.textContent).toBe(
              `start. ${NEW} (C)`,
            );
            expect(summaryText(s.summaryField())).toBe(`${NEW} met`);
          },
          { timeout: 8_000 },
        );
        expect(summaryDisplay(h.row!.summary as string)).toBe(`${NEW} met`);
        expect(dbText(), logOf()).toBe(`start. ${NEW} (C)`);
        expect(h.row!.name).toBe(NEW);

        focusSummaryEnd(s.summaryField());
        await userEvent.keyboard(" X");
        await s.typeAtEnd(s.central()!, " (Q)");
        await expectDb(`start. ${NEW} (C) (Q)`);
        await waitFor(() =>
          expect(summaryDisplay(h.row!.summary as string)).toBe(`${NEW} met X`),
        );
        expectCleanRun(spies);
      });
    },
    T,
  );

  it(
    "T6 狭い表示・名前の保存が版の拒否：確認画面も適用も出ず、名前も本文も変わらない",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await userEvent.click(s.nameField());
      await userEvent.fill(s.nameField(), NEW);
      // 詳細欄が知らないうちに、要約と版が進んだ。
      h.row = { ...h.row, summary: "external", version: 1 };
      await userEvent.tab();

      expect(await waitDialog(1_500), logOf()).toBe(false);
      await sleep(500);
      expect(renameApplyCalls()).toHaveLength(0);
      expect(h.row!.name).toBe(OLD);
      expect(dbText()).toBe(`start. ${OLD}`);
      // toast は名前の拒否の 1 件だけ（要約・本文の保存の失敗や警告を重ねない）。
      expect(errorToasts(spies), logOf()).toHaveLength(1);
      expect(spies.warning, logOf()).not.toHaveBeenCalled();
    },
    T,
  );

  it(
    "T7 広い表示・中央が未保存で旧名の出現が無い：名前の保存の後も中央の保存が通る",
    async () => {
      await withCentralAutoSaveDelay("8000", async () => {
        const spies = spyToasts();
        const s = await setup(WIDE, { content: "start." });
        await s.centralReady("start.");
        await s.typeAtEnd(s.central()!, " (P)");
        await commitName(s, NEW);
        expect(await waitDialog(1_500), logOf()).toBe(false);
        expect(h.row!.name).toBe(NEW);
        await expectDb("start. (P)");

        expect(s.central()?.isEditable).toBe(true);
        await s.typeAtEnd(s.central()!, " (Q)");
        await expectDb("start. (P) (Q)");
        expectCleanRun(spies);
      });
    },
    T,
  );

  it(
    "T8 狭い表示・適用の後の undo／redo：本文が旧名／新名に戻り、保存の拒否が無い",
    async () => {
      const spies = spyToasts();
      const s = await setup(NARROW);
      await s.detailReady(`start. ${OLD}`);
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      expect(await pressApply(), logOf()).toBe(true);
      expect(dbText()).toBe(`start. ${NEW}`);

      await act(async () => {
        await useGlobalHistoryStore.getState().undo();
      });
      expect(dbText(), logOf()).toBe(`start. ${OLD}`);
      expect(h.row!.name).toBe(NEW);
      await act(async () => {
        await useGlobalHistoryStore.getState().redo();
      });
      expect(dbText(), logOf()).toBe(`start. ${NEW}`);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "T9 狭い表示・要約・本文・メモを 1 回で適用した後の undo／redo：版の不一致にならず、全部が旧名／新名に戻る",
    async () => {
      const spies = spyToasts();
      // payload は要約 → 本文 → メモ（gatherRenameSources の順）。native の sort key 順は
      // 本文 < メモ < 要約なので、versions は payload の index 順に [4,2,3]（名前の保存で版は 1）。
      // undo の baseVersion は payload の最後の index の版（3）ではなく、集約の最大（4）でなければならない。
      const s = await setup(NARROW, {
        summary: `${OLD} met`,
        notes: `note ${OLD}`,
      });
      await s.detailReady(`start. ${OLD}`);
      await commitName(s, NEW);
      expect(await waitDialog(8_000), logOf()).toBe(true);
      expect(await pressApply(), logOf()).toBe(true);
      expect(
        renameApplyCalls().map((c) =>
          (c.updates as Array<{ kind: string }>).map((u) => u.kind),
        ),
        logOf(),
      ).toEqual([["codex-summary", "codex-content", "codex-notes"]]);
      const state = () => ({
        summary: h.row!.summary,
        content: dbText(),
        notes: textOf(h.row!.notes),
        version: h.row!.version,
      });
      expect(state(), logOf()).toEqual({
        summary: `${NEW} met`,
        content: `start. ${NEW}`,
        notes: `note ${NEW}`,
        version: 4,
      });

      await act(async () => {
        await useGlobalHistoryStore.getState().undo();
      });
      expect(state(), logOf()).toEqual({
        summary: `${OLD} met`,
        content: `start. ${OLD}`,
        notes: `note ${OLD}`,
        version: 7,
      });
      await act(async () => {
        await useGlobalHistoryStore.getState().redo();
      });
      expect(state(), logOf()).toEqual({
        summary: `${NEW} met`,
        content: `start. ${NEW}`,
        notes: `note ${NEW}`,
        version: 10,
      });
      // 適用（1）→ undo（4）→ redo（7）の baseVersion が、直前の書込み後の版になっている。
      expect(
        h.log
          .filter(
            (e) =>
              e.ev === "codex_rename_apply" || e.ev === "codex_rename_undo",
          )
          .map((e) => [
            e.ev,
            e.ok,
            (e.updates as Array<{ base: number }>).map((u) => u.base),
          ]),
        logOf(),
      ).toEqual([
        ["codex_rename_apply", true, [1, 1, 1]],
        ["codex_rename_undo", true, [4, 4, 4]],
        ["codex_rename_apply", true, [7, 7, 7]],
      ]);
      expectCleanRun(spies);
    },
    T,
  );

  it(
    "R1 広い表示・保存済みの中央に書込みの通知を 1 回送る：中央の読込みは小さい回数で止まる",
    async () => {
      const s = await setup(WIDE);
      await s.centralReady(`start. ${OLD}`);
      const before = h.loads;
      notifySameRendererDocumentWrite(
        { kind: "codex", id: s.id, phaseId: null },
        { domain: "codex", opType: "entry.update", entityId: s.id },
      );
      // act で包まない：止まらない時は act が返らず、赤ではなく hang になる。
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      // 通知 1 回に付き、中央は読み直す（1 回）。往復して読み続けない。
      expect(h.loads - before).toBeGreaterThanOrEqual(1);
      expect(h.loads - before).toBeLessThanOrEqual(2);
      expect(s.central()?.isEditable).toBe(true);
    },
    T,
  );
});
