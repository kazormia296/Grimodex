// @vitest-environment happy-dom
/**
 * Codex の同じ本文を、中央のタブ（EditorPane）と狭いパネルの詳細欄（CodexDetailContent）で
 * 同時に開いた時に、打った文が通知なく DB から消えないことの回帰の試験。
 * 中央がその項目を持つ間、詳細欄の本文は読むだけにし、中央を開く前に詳細欄の未保存を
 * 保存する。
 *
 * 偽の保存の版の照合は native（agent_writes.rs の codex 更新）と同じ形：
 * baseVersion が行の版と一致した時だけ、渡された欄を書いて版を 1 進める。
 * useLicenseEditableSync は mock なので、実際の入力の停止は実 Chromium の試験で見る。
 */
// 共通の mock。ほかの import より先に読む。
import { paneMockState } from "./editorPaneMocks.testSupport";
import { createRevision } from "@/features/revision/api";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { ReactNode } from "react";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import {
  isSummaryEditable,
  replaceSummary,
  summaryText,
} from "@/features/codex/components/summaryField.testSupport";

/** 帯の「自分の版を残す」の届き先の観測。登録に通し番号を振る。 */
const keepMine = vi.hoisted(() => ({
  registered: 0,
  delivered: [] as number[],
}));
vi.mock("./standaloneKeepMine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./standaloneKeepMine")>();
  return {
    ...actual,
    registerStandaloneKeepMine: (
      ...[key, handler, ...rest]: Parameters<
        typeof actual.registerStandaloneKeepMine
      >
    ) => {
      const registration = (keepMine.registered += 1);
      return actual.registerStandaloneKeepMine(
        key,
        (...args) => {
          keepMine.delivered.push(registration);
          return handler(...args);
        },
        ...rest,
      );
    },
  };
});

/** 項目の読みに、残り回数だけ古い行を返す。 */
const oldEntry = vi.hoisted(() => ({ row: null as unknown, left: 0 }));
/** 項目の読みを待たせる（再読み込みの途中を作る）。 */
const reads = vi.hoisted(() => ({
  hold: null as null | Promise<void>,
  onHold: null as null | (() => void),
  fail: false,
}));
vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/codex/api")>();
  return {
    ...actual,
    getCodexEntry: async (
      ...args: Parameters<typeof actual.getCodexEntry>
    ): ReturnType<typeof actual.getCodexEntry> => {
      const latest = await actual.getCodexEntry(...args);
      if (reads.hold) {
        reads.onHold?.();
        await reads.hold;
      }
      if (reads.fail) throw new Error("read failed");
      if (oldEntry.left === 0) return latest;
      oldEntry.left -= 1;
      return oldEntry.row as typeof latest;
    },
  };
});

/** 中央が外れる時の順の観測（retire は AutoSave が退く登録、drain は解除の前の待ち）。 */
const lifecycle = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock("@/hooks/useAutoSave", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAutoSave")>();
  return {
    ...actual,
    flushAutoSavesForEntity: (
      ...args: Parameters<typeof actual.flushAutoSavesForEntity>
    ) => {
      lifecycle.order.push(`drain:${args[0]}`);
      return actual.flushAutoSavesForEntity(...args);
    },
  };
});
vi.mock("./document/documentSaveCoordinator", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./document/documentSaveCoordinator")>();
  return {
    ...actual,
    createDocumentSaveSession: () => {
      const session = actual.createDocumentSaveSession();
      const retire = session.retire.bind(session);
      session.retire = (documentKey) => {
        lifecycle.order.push("retire");
        retire(documentKey);
      };
      return session;
    },
  };
});

import { EditorPane } from "./EditorPane";
import { ExternalEditConflictBanner } from "./ExternalEditConflictBanner";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import {
  createEditorInstanceId,
  detailDraftKey,
  type DocumentKey,
} from "./document/documentKey";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  collectEditorRecoveryDrafts,
  discardDocumentInGroup,
  saveScene,
  announcePersistedBinding,
} from "./editorSaveRegistry";
import { keepMineInStandaloneEditor } from "./standaloneKeepMine";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  activeDocumentHasExternalConflict,
  useTabStore,
  type TabEntry,
} from "./tabStore";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import { moveTabAfterSave, openInSecondaryAfterSave } from "./moveTabAfterSave";
import { toggleLinearModeAfterSave } from "./toggleLinearModeAfterSave";
import { useSceneContentStore } from "./sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { CodexDetailContent } from "@/features/codex/components/CodexDetailContent";
import { useRenamePropagationStore } from "@/features/codex/rename/renamePropagationStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { CodexEntry } from "@/features/codex/api";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { codexEntries, codexEntryPhases } from "@/db/schema";
import * as quiescence from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { claimCenterBody } from "./centerBodyClaims";
import {
  __resetAnnouncerForTest,
  getAnnouncerState,
} from "@/lib/a11y/announcer";
import {
  isCenterBodyClaimed,
  subscribeCenterBodyClaims,
} from "./centerBodyClaims";

const PROJECT_ID = "project-1";

type Row = Record<string, unknown>;
type Save = {
  fields: string[];
  base: number;
  ok: boolean;
  /** 本文を運ぶ保存なら、その平文。 */
  body: string | null;
};

const h = Object.assign(paneMockState, {
  rows: new Map<string, Row>(),
  phase: null as null | Row,
  phaseB: null as null | Row,
  /** 次の保存を、版の照合の前（DB に届く前）で待たせる。 */
  holdArrival: null as null | Promise<void>,
  /** 次の Phase の保存を、DB に書いた後で返事だけ待たせる（送信の返事の前に打つ試験）。 */
  holdReply: null as null | Promise<void>,
  /** 本文を運ぶ保存を失敗させる。 */
  failBody: false,
  failField: null as null | string,
  /** この項目の本文を運ぶ保存だけを失敗させる。 */
  failBodyFor: null as null | string,
  failPhase: false,
  failHeld: false,
  /** Phase の読みを待たせる（再読み込みの途中を作る）。 */
  phaseReadGate: null as
    | Promise<void>
    | ((params?: unknown[]) => Promise<void> | undefined)
    | null,
  phaseWrites: 0,
  saves: [] as Save[],
});

const pmDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

function plainText(raw: string): string {
  const walk = (n: { text?: string; content?: unknown[] }): string =>
    n.text ?? (n.content ?? []).map((c) => walk(c as never)).join("");
  return walk(JSON.parse(raw));
}

const dbBody = (id: string) => plainText(h.rows.get(id)!.content as string);

function installBridge() {
  const columnsOf = (
    table: typeof codexEntries | typeof codexEntryPhases,
    row: Row,
  ) =>
    Object.fromEntries(
      Object.entries(getTableColumns(table)).map(([key, column]) => [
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
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: PROJECT_ID }] } };
        }
        if (h.phase && /from "codex_entry_phases"/.test(sql)) {
          const gate = h.phaseReadGate;
          if (gate) {
            await (typeof gate === "function" ? gate(args?.params) : gate);
          }
          const phases = h.phaseB ? [h.phase, h.phaseB] : [h.phase];
          const rows = phases
            .filter(
              (p) =>
                args?.params?.includes(p.entryId) ||
                args?.params?.includes(p.id),
            )
            .map((p) => columnsOf(codexEntryPhases, p));
          return { ok: true, value: { rows } };
        }
        if (!/from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [] } };
        }
        const all = [...h.rows.values()];
        const matched = all.filter((row) => args?.params?.includes(row.id));
        return {
          ok: true,
          value: {
            rows: (matched.length ? matched : all).map((row) =>
              columnsOf(codexEntries, row),
            ),
          },
        };
      }
      if (
        cmd === "codex_mutate" &&
        args?.payload?.operation === "phase.update" &&
        h.phase
      ) {
        h.phaseWrites++;
        if (
          h.failPhase ||
          (h.failField !== null && args.payload[h.failField] !== undefined)
        )
          return { ok: false, error: "disk is full" };
        const arrival = h.holdArrival;
        h.holdArrival = null;
        if (arrival) await arrival;
        // 待たせた書込みを、着いた時に失敗させる。
        if (h.failHeld) {
          h.failHeld = false;
          return { ok: false, error: "disk is full" };
        }
        const { phaseId, summaryOverride, contentOverride, baseVersion } =
          args.payload;
        const target = phaseId === h.phase.id ? "phase" : "phaseB";
        const phase = h[target];
        if (!phase || phase.id !== phaseId) throw new Error("unknown phase");
        const version = Number(phase.version);
        if (Number(baseVersion) !== version) {
          return { ok: false, error: "phase version conflict" };
        }
        h[target] = {
          ...phase,
          ...(summaryOverride !== undefined ? { summaryOverride } : {}),
          ...(contentOverride !== undefined ? { contentOverride } : {}),
          version: version + 1,
        };
        // 書込みは届いたまま、返事だけを待たせる。
        const reply = h.holdReply;
        h.holdReply = null;
        if (reply) await reply;
        // 返事には、実際の書込みと同じく、この書込みが作った版を添える。
        return {
          ok: true,
          value: { entityId: phaseId, version: version + 1 },
        };
      }
      if (cmd === "timelapse_append_batch") {
        return { ok: true, value: { tailSequence: 1 } };
      }
      if (cmd === "codex_update") {
        const payload = args!.payload!;
        const arrival = h.holdArrival;
        h.holdArrival = null;
        if (arrival) await arrival;
        const id = payload.entryId as string;
        const row = h.rows.get(id)!;
        const base = Number(payload.baseVersion);
        const version = Number(row.version);
        const fields = [
          "name",
          "summary",
          "content",
          "notes",
          "aliases",
          "excludedAliases",
          "readings",
        ].filter((k) => payload[k] !== undefined);
        const failed =
          ((h.failBody || h.failBodyFor === id) &&
            payload.content !== undefined) ||
          (h.failField !== null && payload[h.failField] !== undefined);
        const ok = !failed && base === version;
        h.saves.push({
          fields,
          base,
          ok,
          body:
            typeof payload.content === "string"
              ? plainText(payload.content)
              : null,
        });
        if (failed) return { ok: false, error: "disk is full" };
        if (!ok) {
          return {
            ok: false,
            error: `version conflict: expected ${base} but database has ${version}`,
          };
        }
        const next: Row = { ...row, version: version + 1 };
        for (const key of fields) next[key] = payload[key];
        h.rows.set(id, next);
        return {
          ok: true,
          value: {
            entityId: id,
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

const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** 試験が途中で失敗しても、待たせた保存を残さない（後の試験を巻き込む）。 */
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

/** centralDelay は中央の自動保存の間隔。詳細欄は本文 2 秒、要約 1 秒（製品の固定）。 */
function seed(centralDelay = 600_000) {
  counter += 1;
  const a = `codex-a-${counter}`;
  const b = `codex-b-${counter}`;
  h.autoSaveDelay = centralDelay;
  h.editors.length = 0;
  h.titles.length = 0;
  h.saves.length = 0;
  reads.hold = null;
  reads.onHold = null;
  h.toasts.length = 0;
  h.toastIds.length = 0;
  __resetAnnouncerForTest();
  lifecycle.order.length = 0;
  const row = (id: string, body: string): Row => ({
    id,
    projectId: PROJECT_ID,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    type: "character",
    name: id,
    summary: "",
    content: pmDoc(body),
    aliases: "[]",
    excludedAliases: "[]",
    contextMode: "mentioned",
    childrenBudget: "compact",
  });
  h.rows = new Map([
    [a, row(a, "start.")],
    [b, row(b, "other.")],
  ]);
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  const entries = [...h.rows.values()] as unknown as CodexEntry[];
  useCodexStore.setState({
    entries,
    completionTargets: entries.map((e) => ({
      ...e,
      contextMode: "always",
    })) as never,
    selectedEntry: entries[0],
  });
  installBridge();
  const key: DocumentKey = { kind: "codex", id: a, phaseId: null };
  return { a, b, key };
}

function CodexHost({
  id,
  tab,
  reuse,
}: {
  id: string;
  tab?: string;
  reuse?: boolean;
}) {
  // 製品の詳細欄は、検索で一覧から外れても選んでいる項目を出し続ける。
  const entry = useCodexStore(
    (s) =>
      s.entries.find((e) => e.id === id) ??
      (s.selectedEntry?.id === id ? s.selectedEntry : undefined),
  );
  return entry ? (
    <CodexDetailContent
      key={reuse ? undefined : entry.id}
      entry={entry}
      initialTab={tab}
      onDelete={() => {}}
    />
  ) : null;
}

type View = ReturnType<typeof render>;

/** 詳細欄の本文の editor。読み直しで作り直されるので、毎回 DOM から取る。 */
function bodyEditor(view: View): TiptapEditor {
  const dom = view.container.querySelector(
    '[data-testid="codex-content-editor"] .ProseMirror',
  ) as (HTMLElement & { editor: TiptapEditor }) | null;
  expect(dom).not.toBeNull();
  return dom!.editor;
}

const noticeIn = (view: View) =>
  view.container.querySelector('[data-testid="codex-body-center-notice"]');

/** 詳細欄の本文欄が、指定の文と編集の可否になるまで待つ。 */
async function waitDetail(view: View, text: string, editable: boolean) {
  await waitFor(
    () => {
      const editor = bodyEditor(view);
      expect(editor.state.doc.textContent).toBe(text);
      expect(editor.isEditable).toBe(editable);
    },
    { timeout: 10_000, interval: 10 },
  );
  await sleep(30);
}

async function openDetail(id: string, text = "start.", editable = true) {
  const view = render(<CodexHost id={id} />);
  await waitDetail(view, text, editable);
  return view;
}

const tabElement = (id: string, groupIndex: 0 | 1 = 0) => (
  <EditorPane
    nodeId={id}
    contentType="codex"
    groupIndex={groupIndex}
    onFocus={() => {}}
  />
);

/** 中央のタブを mount するだけ（読込みは待たない）。 */
function mountTab(id: string) {
  const before = h.editors.length;
  const view = render(tabElement(id));
  const editor = () => h.editors[before] as TiptapEditor | undefined;
  return { view, editor };
}

async function waitTab(editor: () => TiptapEditor | undefined, text: string) {
  await waitFor(
    () => {
      expect(editor()?.isEditable).toBe(true);
      expect(editor()!.state.doc.textContent).toBe(text);
    },
    { timeout: 10_000, interval: 10 },
  );
  await sleep(60);
}

async function openTab(id: string, text = "start.") {
  const tab = mountTab(id);
  await waitTab(tab.editor, text);
  return { view: tab.view, editor: tab.editor()! };
}

/** その面の本文欄に focus を移して、末尾に打つ。 */
async function type(editor: TiptapEditor, text: string) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
  });
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  });
  await sleep(60);
}

function changeSummary(view: View, value: string) {
  const field = view.container.querySelector<HTMLElement>(
    '[data-testid="codex-detail-summary"]',
  )!;
  expect(isSummaryEditable(field)).toBe(true);
  replaceSummary(field, value);
}

const bodySaves = () => h.saves.filter((s) => s.fields.includes("content"));

afterEach(async () => {
  for (const open of opens.splice(0)) open();
  h.failBody = false;
  h.failField = null;
  h.failBodyFor = null;
  h.failPhase = false;
  h.failHeld = false;
  h.phaseReadGate = null;
  h.phaseWrites = 0;
  h.holdArrival = null;
  h.holdReply = null;
  oldEntry.left = 0;
  reads.fail = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 40));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.setState({ conflicts: [] });
  useRenamePropagationStore.getState().close();
  h.phase = null;
  h.phaseB = null;
  useTreeStore.setState({ activeSceneId: undefined });
  usePhaseStore.setState({ phasesByEntry: {} });
  useTabStore.setState({
    tabs: [],
    activeTabId: null,
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
    tabStateHydrated: true,
    tabStateProjectId: null,
  });
});

/** Codex パネルの広い表示の中央（CodexManagementPanel と同じ指定）。 */
const wideElement = (id: string) => (
  <EditorPane
    nodeId={id}
    contentType="codex"
    groupIndex={0}
    onFocus={() => {}}
    phaseIdOverride={null}
  />
);

/** 中央の面を開き、その面が登録した帯の届け先の番号を返す。 */
async function openCenter(element: ReturnType<typeof tabElement>) {
  const before = h.editors.length;
  const first = keepMine.registered + 1;
  render(element);
  await waitTab(() => h.editors[before] as TiptapEditor | undefined, "start.");
  const registrations = Array.from(
    { length: keepMine.registered - first + 1 },
    (_, index) => first + index,
  );
  expect(registrations).not.toEqual([]);
  return { editor: h.editors[before] as TiptapEditor, registrations };
}

/** 外の書込みで版が進み、衝突の帯が出た状態にする。 */
function pushOutsideWrite(d: ReturnType<typeof seed>) {
  const outside = {
    ...h.rows.get(d.a)!,
    content: pmDoc("outside."),
    version: 1,
  };
  h.rows.set(d.a, outside);
  act(() => {
    useCodexStore.setState({
      entries: [...h.rows.values()] as unknown as CodexEntry[],
    });
    useExternalWriteStore.getState().pushConflict({
      documentKey: d.key,
      sceneId: d.a,
      domain: "codex",
      opType: "update",
      entityId: d.a,
    });
  });
}

/** 詳細欄の帯の「自分の版を残す」を押し、帯が閉じるまで待つ。 */
async function keepMineFrom(view: View) {
  const keep = view.container.querySelector(
    '[data-testid="external-edit-keep"]',
  ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(keep);
  });
  await waitFor(
    () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
    { timeout: 8_000 },
  );
}

/** 本文欄の末尾に、入力でない変更を入れる（欄の readOnly を通らない経路の代わり）。 */
function insertIgnoringReadOnly(view: View, text: string) {
  const editor = bodyEditor(view);
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  });
}

/** 指定の項目に、いまの場面で有効な Phase（本文の上書きあり）を置く。 */
function seedPhase(entryId: string, withB = false) {
  h.phase = {
    id: "phase-1",
    entryId,
    label: "P",
    anchorNodeId: "scene-1",
    summaryOverride: "s0",
    contentOverride: pmDoc("phase."),
    contextModeOverride: null,
    version: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const phases = [h.phase];
  if (withB) {
    h.phaseB = {
      ...h.phase,
      id: "phase-2",
      anchorNodeId: "scene-2",
      summaryOverride: "B0",
      contentOverride: pmDoc("B0"),
    };
    phases.push(h.phaseB);
  }
  useTreeStore.setState({ activeSceneId: "scene-1" });
  usePhaseStore.setState({
    phasesByEntry: { [entryId]: phases as unknown as CodexEntryPhase[] },
    sceneTimeIndex: buildSceneTimeIndex(
      phases.map((p, index) => ({
        id: p.anchorNodeId,
        projectId: PROJECT_ID,
        parentId: null,
        nodeType: "scene",
        sortOrder: `a${index}`,
        storyTimeOrder: null,
      })) as never,
    ),
    resolutionMode: "reading",
  });
}

describe(
  "中央のタブで開いている間、詳細欄の本文は読むだけ",
  { timeout: 40_000 },
  () => {
    it.each([
      ["中央の自動保存が詳細欄より先（中央 0.5 秒）", 500],
      ["中央の自動保存が詳細欄より後（中央は既定の 2 秒）", 2_000],
    ])(
      "詳細欄で打ち、自動保存の前に中央を開いても、打った文が残る。%s",
      async (_label, centralDelay) => {
        const d = seed(centralDelay);
        const detail = await openDetail(d.a);
        await type(bodyEditor(detail), "[D]");
        expect(h.saves).toEqual([]);
        // 中央が読む前に、詳細欄の未保存が保存される。
        const tab = await openTab(d.a, "start.[D]");
        await type(tab.editor, "[T]");
        await sleep(Math.max(centralDelay, 2_000) + 1_000);
        expect(dbBody(d.a)).toBe("start.[D][T]");
        expect(h.saves.every((s) => s.ok)).toBe(true);
        expect(h.toasts).toEqual([]);
        expect(bodyEditor(detail).isEditable).toBe(false);
      },
    );

    /** 中央の自動保存は 1.5 秒。要約（打ってから 1 秒）が中央の本文より先に着地する。 */
    it.each([
      ["要約の保存が挟まる", true],
      ["本文でない欄の保存が無い", false],
    ])(
      "中央が未保存の間、詳細欄の本文は読むだけで、本文を保存しない。%s",
      async (_label, withSummary) => {
        const d = seed(1_500);
        const tab = await openTab(d.a);
        const detail = await openDetail(d.a, "start.", false);
        expect(noticeIn(detail)?.textContent).toBe(
          i18next.t("codex.detail.bodyOpenInCentralEditor"),
        );
        await type(tab.editor, "[K1]");
        await waitDetail(detail, "start.[K1]", false);
        // 入力が当たってしまっても（程序の挿入）、詳細欄は保存しない。
        await type(bodyEditor(detail), "[K2]");
        if (withSummary) changeSummary(detail, "meta");
        await waitFor(() => expect(dbBody(d.a)).toBe("start.[K1]"), {
          timeout: 8_000,
        });
        await sleep(2_300);
        await type(tab.editor, "[K3]");
        await sleep(2_300);
        expect(bodySaves().map((s) => s.body)).toEqual([
          "start.[K1]",
          "start.[K1][K3]",
        ]);
        expect(dbBody(d.a)).toBe("start.[K1][K3]");
        expect(summaryDisplay(h.rows.get(d.a)!.summary as string)).toBe(
          withSummary ? "meta" : "",
        );
        expect(h.saves.every((s) => s.ok)).toBe(true);
        expect(h.toasts).toEqual([]);
      },
    );

    it("後から開いた欄も読むだけで、タブを切り替えると前の項目は編集できる", async () => {
      const d = seed();
      const first = await openDetail(d.a);
      const tab = await openTab(d.a);
      await waitDetail(first, "start.", false);
      expect(noticeIn(first)).not.toBeNull();
      const later = await openDetail(d.a, "start.", false);
      expect(noticeIn(later)).not.toBeNull();
      const other = await openDetail(d.b, "other.");
      expect(noticeIn(other)).toBeNull();
      act(() => {
        tab.view.rerender(tabElement(d.b));
      });
      await waitDetail(first, "start.", true);
      await waitDetail(later, "start.", true);
      await waitDetail(other, "other.", false);
      expect(noticeIn(first)).toBeNull();
      expect(noticeIn(other)).not.toBeNull();
    });

    it("分割の 2 面で開いた時は、両方が閉じるまで読むだけ", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const left = await openTab(d.a);
      const right = await openTab(d.a);
      await waitDetail(detail, "start.", false);
      left.view.unmount();
      await sleep(300);
      expect(bodyEditor(detail).isEditable).toBe(false);
      right.view.unmount();
      await waitDetail(detail, "start.", true);
    });

    it("Phase の本文も、ベースの本文も読むだけになる", async () => {
      const d = seed();
      seedPhase(d.a);
      const detail = await openDetail(d.a, "phase.");
      await openTab(d.a, "phase.");
      await waitDetail(detail, "phase.", false);
      expect(noticeIn(detail)).not.toBeNull();
      act(() => {
        useTreeStore.setState({ activeSceneId: undefined });
      });
      await waitDetail(detail, "start.", false);
      expect(noticeIn(detail)).not.toBeNull();
    });

    it("Phase の本文の未保存も、中央が読む前に保存する", async () => {
      const d = seed();
      seedPhase(d.a);
      const detail = await openDetail(d.a, "phase.");
      await type(bodyEditor(detail), "[D]");
      expect(plainText(h.phase!.contentOverride as string)).toBe("phase.");
      await openTab(d.a, "phase.[D]");
      expect(plainText(h.phase!.contentOverride as string)).toBe("phase.[D]");
      expect(dbBody(d.a)).toBe("start.");
      expect(h.toasts).toEqual([]);
    });

    it("Phase の欄が外れた直後に中央を開いても、打った文を読む", async () => {
      const d = seed();
      seedPhase(d.a);
      const detail = await openDetail(d.a, "phase.");
      await type(bodyEditor(detail), "[D]");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      detail.unmount();
      const tab = mountTab(d.a);
      await sleep(400);
      // 外れた欄の Phase の保存が着地するまで、中央は読まない。
      expect(tab.editor()?.state.doc.textContent ?? "").toBe("");
      await act(async () => {
        arrival.open();
      });
      await waitTab(tab.editor, "phase.[D]");
      expect(plainText(h.phase!.contentOverride as string)).toBe("phase.[D]");
    });

    it("外れた本文の失敗下書きを再保存してから中央を開き、続けた入力も保存する", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      h.failBody = true;
      await type(bodyEditor(detail), "[D]");
      detail.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      expect(dbBody(d.a)).toBe("start.");
      h.failBody = false;

      const tab = await openTab(d.a, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
      await type(tab.editor, "[E]");
      await act(async () => saveScene(d.a));
      expect(dbBody(d.a)).toBe("start.[D][E]");
    });

    it("失敗が続く間は中央を開かず通知し、回復後の全 flush で下書きを保存する", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      h.failBody = true;
      await type(bodyEditor(detail), "[D]");
      detail.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      const tab = mountTab(d.a);
      await waitFor(() => expect(centerNotices()).toHaveLength(1));
      expect(tab.editor()?.state.doc.textContent ?? "").toBe("");
      expect(getAnnouncerState().polite).not.toContain(
        i18next.t("autoSave.recovered"),
      );
      h.failBody = false;
      await act(async () => flushAllAutoSaves());
      expect(dbBody(d.a)).toBe("start.[D]");
    });

    it.each([
      ["要約", "summary", false],
      ["メモ", "notes", false],
      ["Phase の要約", "summaryOverride", true],
    ])(
      "%sだけの失敗した下書きは、中央を塞がない",
      async (_name, field, phase) => {
        const d = seed();
        if (phase) seedPhase(d.a);
        const text = phase ? "phase." : "start.";
        const detail =
          field === "notes"
            ? render(<CodexHost id={d.a} tab="research" />)
            : await openDetail(d.a, text);
        h.failField = field;
        if (field === "summary") changeSummary(detail, "meta");
        if (field === "summaryOverride") {
          const area = [...detail.container.querySelectorAll("textarea")].find(
            (candidate) => candidate.value === "s0",
          )!;
          act(() => {
            fireEvent.change(area, { target: { value: "meta" } });
          });
        }
        if (field === "notes") {
          const memo = await waitFor(() => {
            const dom = detail.container.querySelector(".ProseMirror");
            expect(dom).not.toBeNull();
            return (dom as HTMLElement & { editor: TiptapEditor }).editor;
          });
          await type(memo, "meta");
        }
        detail.unmount();
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));

        await openTab(d.a, text);

        expect(centerNotices()).toHaveLength(0);
      },
    );

    it("外れた Phase 本文の失敗下書きを再保存してから中央を開く", async () => {
      const d = seed();
      seedPhase(d.a);
      const detail = await openDetail(d.a, "phase.");
      h.failPhase = true;
      await type(bodyEditor(detail), "[D]");
      detail.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      expect(plainText(h.phase!.contentOverride as string)).toBe("phase.");
      h.failPhase = false;

      const tab = await openTab(d.a, "phase.[D]");
      expect(plainText(h.phase!.contentOverride as string)).toBe("phase.[D]");
      expect(tab.editor.state.doc.textContent).toBe("phase.[D]");
    });

    it("広い表示の中央が本文欄を隠している間は、読むだけの表示を出さない", async () => {
      const d = seed();
      const entry = useCodexStore.getState().entries[0]!;
      const wide = render(
        <CodexDetailContent
          entry={entry}
          onDelete={() => {}}
          center="mounted"
        />,
      );
      const narrow = await openDetail(d.a);
      await openTab(d.a);
      await waitDetail(narrow, "start.", false);
      expect(noticeIn(narrow)).not.toBeNull();
      expect(noticeIn(wide)).toBeNull();
    });

    it("中央を閉じた後は、中央の保存を待って DB を読み直してから編集できる", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const tab = await openTab(d.a);
      await type(tab.editor, "[T]");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      tab.view.unmount();
      await sleep(300);
      // 中央の保存が着地していない。
      expect(dbBody(d.a)).toBe("start.");
      expect(bodyEditor(detail).isEditable).toBe(false);
      await act(async () => {
        arrival.open();
      });
      await waitDetail(detail, "start.[T]", true);
      expect(noticeIn(detail)).toBeNull();
      await type(bodyEditor(detail), "[D]");
      await waitFor(() => expect(dbBody(d.a)).toBe("start.[T][D]"), {
        timeout: 8_000,
      });
    });

    it("中央の解除は、中央の AutoSave が退いた後に中央の保存を待つ", async () => {
      const d = seed();
      const tab = await openTab(d.a);
      await type(tab.editor, "[T]");
      lifecycle.order.length = 0;
      tab.view.unmount();
      await sleep(200);
      expect(lifecycle.order).toEqual(["retire", "drain:codex"]);
      expect(dbBody(d.a)).toBe("start.[T]");
    });

    it("「保存せずに閉じる」で捨てた文は、詳細欄に残らず、保存もされない", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const tab = await openTab(d.a);
      await type(tab.editor, "[X]");
      await waitDetail(detail, "start.[X]", false);
      act(() => {
        discardDocumentInGroup(d.a, 0);
      });
      tab.view.unmount();
      await waitDetail(detail, "start.", true);
      await type(bodyEditor(detail), "[D]");
      await waitFor(() => expect(dbBody(d.a)).toBe("start.[D]"), {
        timeout: 8_000,
      });
      expect(bodySaves().map((s) => s.body)).toEqual(["start.[D]"]);
    });

    it.each([
      ["一覧にある", true],
      // 検索や種別の絞り込みで、一覧に無い。
      ["一覧に無い", false],
    ])(
      "詳細欄の帯の「自分の版を残す」は、タブの中央の本文を保存する（項目が%s）",
      async (_label, listed) => {
        const d = seed();
        const detail = await openDetail(d.a);
        const tab = await openTab(d.a);
        await type(tab.editor, "[T]");
        pushOutsideWrite(d);
        if (!listed) act(() => useCodexStore.setState({ entries: [] }));
        await keepMineFrom(detail);
        // 中央は版を取り直して保存を予約する（この試験の自動保存は発火しないので流す）。
        // 届いていなければ、古い版の保存は拒まれる。
        await act(async () => {
          await saveScene(d.a);
        });
        expect(dbBody(d.a)).toBe("start.[T]");
      },
    );

    it("詳細欄が外れた直後に中央を開いても、打った文を読む", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      await type(bodyEditor(detail), "[D]");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      detail.unmount();
      const tab = mountTab(d.a);
      await sleep(400);
      // 外れた欄の保存が着地するまで、中央は読まない。
      expect(tab.editor()?.state.doc.textContent ?? "").toBe("");
      await act(async () => {
        arrival.open();
      });
      await waitTab(tab.editor, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
    });

    it("別の項目を開いた後で中央が同じ項目を開き直すと、もう一度詳細欄を保存してから読む", async () => {
      const d = seed();
      const tab = await openTab(d.a);
      const detail = await openDetail(d.a, "start.", false);
      act(() => {
        tab.view.rerender(tabElement(d.b));
      });
      await waitTab(() => tab.editor, "other.");
      await waitDetail(detail, "start.", true);
      await type(bodyEditor(detail), "[D]");
      act(() => {
        tab.view.rerender(tabElement(d.a));
      });
      await waitTab(() => tab.editor, "start.[D]");
      await waitDetail(detail, "start.[D]", false);
      await act(async () => {
        await saveScene(d.a);
      });
      expect(dbBody(d.a)).toBe("start.[D]");
      expect(h.saves.every((s) => s.ok)).toBe(true);
    });

    it.each(["広い表示が先", "タブが先"])(
      "帯の「自分の版を残す」は、広い表示の中央があればそちらに届く（%s）",
      async (order) => {
        const d = seed();
        const detail = render(
          <CodexDetailContent
            entry={useCodexStore.getState().entries[0]!}
            onDelete={() => {}}
            center="mounted"
          />,
        );
        const first = await openCenter(
          order === "タブが先" ? tabElement(d.a) : wideElement(d.a),
        );
        const second = await openCenter(
          order === "タブが先" ? wideElement(d.a) : tabElement(d.a),
        );
        const wide = order === "タブが先" ? second : first;
        await type(wide.editor, "[W]");
        keepMine.delivered.length = 0;
        const registered = keepMine.registered;
        pushOutsideWrite(d);
        await keepMineFrom(detail);
        // 押すまでの間に、どの面も登録し直していない。
        expect(keepMine.registered).toBe(registered);
        expect(keepMine.delivered).toHaveLength(1);
        expect(wide.registrations).toContain(keepMine.delivered[0]);
        await act(async () => {
          await saveScene(d.a);
        });
        expect(dbBody(d.a)).toBe("start.[W]");
        expect(h.saves.every((s) => s.ok)).toBe(true);
      },
    );

    it.each([
      ["分割の 2 面で、先に登録した左に打つ", "split"],
      ["広い表示とタブで、タブに打つ", "wideAndTab"],
    ])(
      "帯の「自分の版を残す」は、未保存の面に届く（%s）",
      async (_label, shape) => {
        const d = seed();
        const detail = render(
          <CodexDetailContent
            entry={useCodexStore.getState().entries[0]!}
            onDelete={() => {}}
            center="mounted"
          />,
        );
        const first = await openCenter(
          shape === "split" ? tabElement(d.a, 0) : tabElement(d.a),
        );
        const second = await openCenter(
          shape === "split" ? tabElement(d.a, 1) : wideElement(d.a),
        );
        const typed = first;
        await type(typed.editor, "[L]");
        keepMine.delivered.length = 0;
        const registered = keepMine.registered;
        pushOutsideWrite(d);
        await keepMineFrom(detail);
        expect(keepMine.registered).toBe(registered);
        expect(keepMine.delivered).toHaveLength(1);
        expect(typed.registrations).toContain(keepMine.delivered[0]);
        expect(second.registrations).not.toContain(keepMine.delivered[0]);
        await act(async () => {
          await saveScene(d.a);
        });
        expect(dbBody(d.a)).toBe("start.[L]");
        // 以後の打鍵も保存される。
        await type(typed.editor, "[M]");
        await act(async () => {
          await saveScene(d.a);
        });
        expect(dbBody(d.a)).toBe("start.[L][M]");
        expect(h.saves.every((s) => s.ok)).toBe(true);
      },
    );

    it("どの面も未保存でなければ、帯の「自分の版を残す」は広い表示の中央に届く", async () => {
      const d = seed();
      const detail = render(
        <CodexDetailContent
          entry={useCodexStore.getState().entries[0]!}
          onDelete={() => {}}
          center="mounted"
        />,
      );
      const wide = await openCenter(wideElement(d.a));
      await openCenter(tabElement(d.a));
      keepMine.delivered.length = 0;
      pushOutsideWrite(d);
      await keepMineFrom(detail);
      expect(keepMine.delivered).toHaveLength(1);
      expect(wide.registrations).toContain(keepMine.delivered[0]);
    });

    it("pane を mount した直後（読込みの前）から詳細欄は止まり、変更が入っても保存しない", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const body = bodyEditor(detail);
      // 登録の通知の中（React の再描画の前）の可否を控え、そこで入力でない変更も
      // 入れる。本文欄の購読より後に足す。
      const duringNotify: boolean[] = [];
      const stop = subscribeCenterBodyClaims(() => {
        if (duringNotify.length > 0) return;
        duringNotify.push(body.isEditable);
        body.commands.insertContentAt(body.state.doc.content.size - 1, "[N]");
      });
      const tab = mountTab(d.a);
      stop();
      // ここまで同期。中央はまだ読んでいない。
      expect(tab.editor()?.state.doc.textContent ?? "").toBe("");
      expect(isCenterBodyClaimed("codex", d.a)).toBe(true);
      expect(duringNotify[0]).toBe(false);
      expect(body.isEditable).toBe(false);
      expect(noticeIn(detail)).not.toBeNull();
      insertIgnoringReadOnly(detail, "[X]");
      await waitTab(tab.editor, "start.");
      await sleep(2_300);
      expect(bodySaves()).toEqual([]);
      expect(dbBody(d.a)).toBe("start.");
    });

    it("詳細欄の保存を待つ間にタブを切り替えても、古い読込みは後の項目の登録を下ろさない", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const other = await openDetail(d.b, "other.");
      await type(bodyEditor(detail), "[D]");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      const tab = mountTab(d.a);
      await sleep(300);
      expect(bodySaves()).toEqual([]);
      act(() => {
        tab.view.rerender(tabElement(d.b));
      });
      await waitTab(tab.editor, "other.");
      await waitDetail(other, "other.", false);
      // 古い試行が待っていた保存が着地する。
      await act(async () => {
        arrival.open();
      });
      await sleep(500);
      expect(isCenterBodyClaimed("codex", d.b)).toBe(true);
      expect(bodyEditor(other).isEditable).toBe(false);
      expect(noticeIn(other)).not.toBeNull();
      expect(isCenterBodyClaimed("codex", d.a)).toBe(false);
      expect(tab.editor()!.state.doc.textContent).toBe("other.");
      await waitDetail(detail, "start.[D]", true);
      expect(dbBody(d.a)).toBe("start.[D]");
      expect(dbBody(d.b)).toBe("other.");
    });

    it("帯の「自分の版を残す」の後に詳細欄の項目を切り替えても、詳細欄は本文を保存しない", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const tab = await openTab(d.a);
      await type(tab.editor, "[T]");
      pushOutsideWrite(d);
      await keepMineFrom(detail);
      // 欄が外れる（unmount の保存）。
      act(() => {
        detail.rerender(<CodexHost id={d.b} />);
      });
      await sleep(600);
      expect(bodySaves()).toEqual([]);
      expect(dbBody(d.a)).toBe("outside.");
      await act(async () => {
        await saveScene(d.a);
      });
      expect(dbBody(d.a)).toBe("start.[T]");
      expect(h.saves.every((s) => s.ok)).toBe(true);
    });

    it.each(["base", "Phase"])(
      "中央が持つ項目の詳細欄に入力でない変更が入っても、項目の切替えで本文（%s）を保存しない",
      async (which) => {
        const d = seed();
        if (which === "Phase") seedPhase(d.a);
        const text = which === "Phase" ? "phase." : "start.";
        const detail = await openDetail(d.a, text);
        await openTab(d.a, text);
        await waitDetail(detail, text, false);
        insertIgnoringReadOnly(detail, "[X]");
        act(() => {
          detail.rerender(<CodexHost id={d.b} />);
        });
        await sleep(600);
        expect(bodySaves()).toEqual([]);
        expect(dbBody(d.a)).toBe("start.");
        if (which === "Phase") {
          expect(plainText(h.phase!.contentOverride as string)).toBe("phase.");
          expect(h.phase!.version).toBe(0);
        }
      },
    );

    it.each([2, 3])(
      "タブを閉じた後の読み直しも、手元より古い行は 3 回まで読み直して当てない（古い読み %i 回）",
      async (stale) => {
        const d = seed();
        oldEntry.row = { ...useCodexStore.getState().entries[0]! };
        const detail = await openDetail(d.a);
        const tab = await openTab(d.a);
        await type(tab.editor, "[T]");
        await act(async () => {
          await saveScene(d.a);
        });
        h.toasts.length = 0;
        oldEntry.left = stale;
        tab.view.unmount();
        if (stale < 3) {
          await waitDetail(detail, "start.[T]", true);
          expect(h.toasts).toEqual([]);
        } else {
          await waitFor(
            () =>
              expect(h.toasts).toEqual([i18next.t("codex.store.loadFailed")]),
            { timeout: 8_000 },
          );
          // 古い行は当てない。本文の保存は 2 件ともタブのもの（直接の保存と、タブが
          // 外れる時の保存）で、詳細欄は書いていない。
          expect(bodyEditor(detail).state.doc.textContent).toBe("start.[T]");
          expect(bodySaves().map((s) => s.body)).toEqual([
            "start.[T]",
            "start.[T]",
          ]);
        }
        expect(oldEntry.left).toBe(0);
        expect(dbBody(d.a)).toBe("start.[T]");
      },
    );
  },
);

/** SceneEditor と同じ条件で、面の active のタブを中央に描く。 */
function TabHost({ group }: { group: 0 | 1 }) {
  const nodeId = useTabStore((s) =>
    group === 0
      ? s.activeTabId
      : s.secondaryGroupOpen
        ? s.secondaryActiveTabId
        : null,
  );
  const contentType = useTabStore(
    (s) =>
      (group === 0 ? s.tabs : s.secondaryTabs).find((t) => t.nodeId === nodeId)
        ?.contentType ?? "scene",
  );
  return nodeId ? (
    <EditorPane
      nodeId={nodeId}
      contentType={contentType}
      groupIndex={group}
      onFocus={() => {}}
    />
  ) : null;
}

/** 面を描く。戻り値はその面の editor（pane が mount した後に取れる）。 */
function mountPane(group: 0 | 1 = 0) {
  let before = h.editors.length;
  render(<TabHost group={group} />);
  const editor = () => h.editors[before] as TiptapEditor | undefined;
  /** 次に mount する pane を指し直す。 */
  const expectRemount = () => {
    before = h.editors.length;
  };
  return Object.assign(editor, { expectRemount });
}

const codexTab = (nodeId: string, isPreview = false): TabEntry => ({
  nodeId,
  isPreview,
  contentType: "codex",
});

const tabs = () => useTabStore.getState();
const primary = () => ({
  ids: tabs().tabs.map((t) => t.nodeId),
  active: tabs().activeTabId,
});
const secondary = () => ({
  ids: tabs().secondaryTabs.map((t) => t.nodeId),
  active: tabs().secondaryActiveTabId,
});

const centerNotices = () =>
  h.toasts.flatMap((message, index) =>
    message === i18next.t("codex.detail.centerOpenSaveFailed")
      ? [h.toastIds[index]]
      : [],
  );

/** 詳細欄で打ち、本文の保存が失敗する状態にする。 */
async function unsavedDetail(id: string, text = "start.") {
  const detail = await openDetail(id, text);
  await type(bodyEditor(detail), "[D]");
  h.failBody = true;
  return detail;
}

/** 操作の後、詳細欄の本文の保存が試され、画面が落ち着くまで待つ。 */
async function openAndFail(open: () => void) {
  const before = bodySaves().length;
  act(open);
  await waitFor(() => expect(bodySaves().length).toBeGreaterThan(before), {
    timeout: 8_000,
  });
  await sleep(500);
}

/** 詳細欄の文と未保存の印が残り、打てて、DB は変わらない。 */
async function expectDetailKept(view: View, d: ReturnType<typeof seed>) {
  await waitDetail(view, "start.[D]", true);
  expect(noticeIn(view)).toBeNull();
  expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(true);
  expect(dbBody(d.a)).toBe("start.");
  expect(isCenterBodyClaimed("codex", d.a)).toBe(false);
}

describe(
  "中央を開く前の詳細欄の保存に失敗したら、中央は開かず通知して戻る",
  { timeout: 40_000 },
  () => {
    it("前のタブから切り替えた時は戻り、今回開いたタブは閉じる。保存が通れば打った文が中央に出る", async () => {
      const d = seed();
      act(() => tabs().openCodexTab(d.b));
      const pane = mountPane();
      await waitTab(pane, "other.");
      await type(pane()!, "[B]");
      await act(async () => {
        await saveScene(d.b);
      });
      // 前の項目の切替え前の保存は通し、詳細欄の項目の本文だけ失敗させる。
      const detail = await openDetail(d.a);
      await type(bodyEditor(detail), "[D]");
      h.failBodyFor = d.a;
      await openAndFail(() => tabs().openCodexTab(d.a));
      expect(primary()).toEqual({ ids: [d.b], active: d.b });
      await waitTab(pane, "other.[B]");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
      // 戻った文書は読み直していないので、切替え前の打鍵を取り消せる。
      act(() => {
        pane()!.commands.undo();
      });
      expect(pane()!.state.doc.textContent).toBe("other.");
      act(() => {
        pane()!.commands.redo();
      });
      // 戻った項目の登録は残り、中央で打った文は保存される。
      expect(isCenterBodyClaimed("codex", d.b)).toBe(true);
      const other = await openDetail(d.b, "other.[B]", false);
      h.failBodyFor = null;
      await type(pane()!, "[C]");
      await act(async () => {
        await saveScene(d.b);
      });
      expect(dbBody(d.b)).toBe("other.[B][C]");
      expect(bodyEditor(other).isEditable).toBe(false);
      act(() => tabs().openCodexTab(d.a));
      await waitTab(pane, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
      expect(primary()).toEqual({ ids: [d.b, d.a], active: d.a });
    });

    it("開く操作で捨てられたプレビューのタブは、戻して前の文書に戻る", async () => {
      const d = seed();
      act(() =>
        useTabStore.setState({
          tabs: [codexTab(d.b, true)],
          activeTabId: d.b,
        }),
      );
      const pane = mountPane();
      await waitTab(pane, "other.");
      const detail = await unsavedDetail(d.a);
      await openAndFail(() => tabs().openCodexTab(d.a));
      expect(tabs().tabs).toEqual([codexTab(d.b, true)]);
      expect(tabs().activeTabId).toBe(d.b);
      await waitTab(pane, "other.");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    it("裏にあったタブを前面にして失敗した時は、戻るだけでタブは残る", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      act(() =>
        useTabStore.setState({
          tabs: [codexTab(d.a), codexTab(d.b)],
          activeTabId: d.b,
        }),
      );
      const pane = mountPane();
      await waitTab(pane, "other.");
      await type(bodyEditor(detail), "[D]");
      h.failBody = true;
      await openAndFail(() => tabs().setActiveTab(d.a));
      expect(primary()).toEqual({ ids: [d.a, d.b], active: d.b });
      await waitTab(pane, "other.");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    it("唯一のタブで失敗した時は閉じる。開き直すと、通れば打った文を読む", async () => {
      const d = seed();
      const pane = mountPane();
      const detail = await unsavedDetail(d.a);
      await openAndFail(() => tabs().openCodexTab(d.a));
      expect(primary()).toEqual({ ids: [], active: null });
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
      h.failBody = false;
      pane.expectRemount();
      act(() => tabs().openCodexTab(d.a));
      await waitTab(pane, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
    });

    it("面がまだ無い時に開いたタブは、ほかのタブがあっても閉じる", async () => {
      const d = seed();
      const detail = await unsavedDetail(d.a);
      act(() =>
        useTabStore.setState({ tabs: [codexTab(d.b)], activeTabId: d.b }),
      );
      act(() => tabs().openCodexTab(d.a));
      let pane!: ReturnType<typeof mountPane>;
      await openAndFail(() => {
        pane = mountPane();
      });
      expect(primary()).toEqual({ ids: [d.b], active: d.b });
      await waitTab(pane, "other.");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    it("別の項目を右へ移す時に詳細欄の保存が失敗したら、そのタブを閉じる（面は残る）", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      act(() =>
        useTabStore.setState({
          tabs: [codexTab(d.a), codexTab(d.b)],
          activeTabId: d.b,
        }),
      );
      const left = mountPane(0);
      mountPane(1);
      await waitTab(left, "other.");
      await type(bodyEditor(detail), "[D]");
      h.failBody = true;
      await openAndFail(() => {
        tabs().openInSecondaryGroup(d.a);
        expect(primary()).toEqual({ ids: [d.b], active: d.b });
        expect(secondary()).toEqual({ ids: [d.a], active: d.a });
      });
      expect(secondary()).toEqual({ ids: [], active: null });
      expect(tabs().secondaryGroupOpen).toBe(true);
      expect(primary()).toEqual({ ids: [d.b], active: d.b });
      await waitTab(left, "other.");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    // 残る制限：詳細欄の未保存は、移す前の保存の対象にならない（詳細欄の保存の口は
    // 中央の面の外）。保存が失敗すると、右の面が開く時に中央では開かず、タブは
    // 左右どちらにも残らない（下書きと通知は残る）。master の移動（ドラッグ）と同じ。
    it("画面の入口（右へ移す操作）で詳細欄の保存が失敗した時は、タブは閉じ、詳細欄の下書きと通知は残る（既存の移動と同じ）", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      act(() =>
        useTabStore.setState({
          tabs: [codexTab(d.a), codexTab(d.b)],
          activeTabId: d.b,
        }),
      );
      const left = mountPane(0);
      mountPane(1);
      await waitTab(left, "other.");
      await type(bodyEditor(detail), "[D]");
      h.failBody = true;
      h.toasts.length = 0;
      const opened = vi.fn();
      await openAndFail(() => openInSecondaryAfterSave(d.a, undefined, opened));
      expect(primary()).toEqual({ ids: [d.b], active: d.b });
      expect(secondary()).toEqual({ ids: [], active: null });
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    /** loadTabState の反映と同じ形（project の切替えの後にまとめて入る）。 */
    const restore = (next: Partial<ReturnType<typeof tabs>>) => {
      useTabStore.setState({ tabStateHydrated: false });
      useTabStore.setState({
        ...next,
        tabStateHydrated: true,
        tabStateProjectId: PROJECT_ID,
      });
    };

    it("タブの復元で 2 面とも失敗しても、どちらの面も読込み中で残らない", async () => {
      const d = seed();
      mountPane(0);
      mountPane(1);
      const detail = await unsavedDetail(d.a);
      await openAndFail(() =>
        restore({
          tabs: [codexTab(d.a)],
          activeTabId: d.a,
          secondaryTabs: [codexTab(d.a)],
          secondaryActiveTabId: d.a,
          secondaryGroupOpen: true,
        }),
      );
      await waitFor(() => {
        expect(primary()).toEqual({ ids: [], active: null });
        expect(secondary()).toEqual({ ids: [], active: null });
      });
      // 同じ id なので、画面に出る通知は 1 つ。
      expect(new Set(centerNotices()).size).toBe(1);
      expect(centerNotices()[0]).not.toBeNull();
      await expectDetailKept(detail, d);
    });

    it("復元されたタブで戻り先が無く、ほかのタブがある時は、そのタブを残して隣を出す", async () => {
      const d = seed();
      const pane = mountPane();
      const detail = await unsavedDetail(d.a);
      pane.expectRemount();
      await openAndFail(() =>
        restore({ tabs: [codexTab(d.a), codexTab(d.b)], activeTabId: d.a }),
      );
      expect(primary()).toEqual({ ids: [d.a, d.b], active: d.b });
      await waitTab(pane, "other.");
      expect(centerNotices()).toHaveLength(1);
      await expectDetailKept(detail, d);
    });

    it("復元されたタブがどれも失敗しても、行き来を繰り返さない", async () => {
      const d = seed();
      const first = await openDetail(d.a);
      const second = await openDetail(d.b, "other.");
      mountPane();
      await type(bodyEditor(first), "[D]");
      await type(bodyEditor(second), "[E]");
      h.failBody = true;
      await openAndFail(() =>
        restore({ tabs: [codexTab(d.a), codexTab(d.b)], activeTabId: d.a }),
      );
      await sleep(1_000);
      expect(primary()).toEqual({ ids: [], active: null });
      expect(centerNotices().length).toBeLessThanOrEqual(3);
      expect(bodyEditor(first).state.doc.textContent).toBe("start.[D]");
      expect(bodyEditor(second).state.doc.textContent).toBe("other.[E]");
    });

    it.each(["前のタブあり", "唯一のタブ"])(
      "衝突の帯で保存できない時も、閉じる guard に止められない（%s）",
      async (shape) => {
        const d = seed();
        const pane = mountPane();
        if (shape === "前のタブあり") {
          act(() => tabs().openCodexTab(d.b));
          await waitTab(pane, "other.");
        }
        const detail = await openDetail(d.a);
        await type(bodyEditor(detail), "[D]");
        pushOutsideWrite(d);
        await sleep(60);
        act(() => tabs().openCodexTab(d.a));
        await sleep(900);
        expect(primary()).toEqual(
          shape === "前のタブあり"
            ? { ids: [d.b], active: d.b }
            : { ids: [], active: null },
        );
        if (shape === "前のタブあり") await waitTab(pane, "other.");
        expect(centerNotices()).toHaveLength(1);
        expect(bodyEditor(detail).state.doc.textContent).toBe("start.[D]");
        expect(bodyEditor(detail).isEditable).toBe(true);
        expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
        expect(dbBody(d.a)).toBe("outside.");
        expect(bodySaves()).toEqual([]);
      },
    );
  },
);

type RestoreField = "summary" | "content" | "notes";

describe(
  "保存できなかった Codex の文を、開き直した詳細欄に戻す（問 90）",
  { timeout: 35_000 },
  () => {
    const fieldTable = [
      ["要約", "summary"],
      ["本文", "content"],
      ["メモ", "notes"],
    ] as const;

    const tabOf = (field: RestoreField) =>
      field === "notes" ? "research" : undefined;

    const noteEditor = (view: View) => {
      const dom = view.container.querySelector(".ProseMirror") as
        | (HTMLElement & { editor: TiptapEditor })
        | null;
      return dom?.editor;
    };

    async function openField(id: string, field: RestoreField) {
      const view = render(<CodexHost id={id} tab={tabOf(field)} />);
      await waitFor(
        () => {
          if (field === "notes") expect(noteEditor(view)).toBeDefined();
          else expect(bodyEditor(view).isEditable).toBe(true);
        },
        { timeout: 10_000, interval: 10 },
      );
      await sleep(30);
      return view;
    }

    const shown = (view: View, field: RestoreField) => {
      if (field === "summary") {
        return summaryText(
          view.container.querySelector<HTMLElement>(
            '[data-testid="codex-detail-summary"]',
          )!,
        );
      }
      const editor = field === "content" ? bodyEditor(view) : noteEditor(view);
      return editor!.state.doc.textContent;
    };

    const stored = (id: string, field: RestoreField) => {
      const value = (h.rows.get(id)![field] as string | undefined) ?? "";
      if (field === "summary") return summaryDisplay(value);
      return value ? plainText(value) : "";
    };

    /** 欄ごとの打った後の表示（本文は種の文に足す）。 */
    const draftText = (field: RestoreField) =>
      field === "content" ? "start.[D]" : "[D]";
    const beforeText = (field: RestoreField) =>
      field === "content" ? "start." : "";

    async function edit(view: View, field: RestoreField) {
      if (field === "summary") changeSummary(view, "[D]");
      else {
        await type(
          field === "content" ? bodyEditor(view) : noteEditor(view)!,
          "[D]",
        );
      }
    }

    /** 要約・メモの失敗は同時に 1 欄まで（harness の `failField`）。本文は別。 */
    function setFailing(fields: readonly RestoreField[], failing: boolean) {
      h.failBody = failing && fields.includes("content");
      h.failField =
        (failing && fields.find((field) => field !== "content")) || null;
    }

    async function leaveFailedDraft(
      id: string,
      ...fields: readonly RestoreField[]
    ) {
      const view = await openField(id, fields[0]!);
      setFailing(fields, true);
      for (const field of fields) await edit(view, field);
      const toasts = h.toasts.length;
      view.unmount();
      await waitFor(
        () =>
          expect(h.toasts.length).toBeGreaterThanOrEqual(
            toasts + fields.length,
          ),
        { timeout: 8_000 },
      );
      setFailing(fields, false);
    }

    function changeOutside(id: string, field: RestoreField, text: string) {
      const row = h.rows.get(id)!;
      h.rows.set(id, {
        ...row,
        [field]: field === "summary" ? text : pmDoc(text),
        version: Number(row.version) + 1,
      });
      act(() =>
        useCodexStore.setState({
          entries: [...h.rows.values()] as unknown as CodexEntry[],
        }),
      );
    }

    const banner = (view: View, which: "keep" | "reload") =>
      view.container.querySelector(
        `[data-testid="external-edit-${which}"]`,
      ) as HTMLButtonElement | null;

    it.each(fieldTable)(
      "%s：開き直した欄に戻り、保存される",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        expect(stored(d.a, field)).toBe(beforeText(field));

        const reopened = await openField(d.a, field);

        await waitFor(
          () => expect(shown(reopened, field)).toBe(draftText(field)),
          { timeout: 8_000 },
        );
        await waitFor(() => expect(stored(d.a, field)).toBe(draftText(field)), {
          timeout: 8_000,
        });
        await act(async () => flushAllAutoSaves());
        expect(stored(d.a, field)).toBe(draftText(field));
      },
    );

    it.each(fieldTable)(
      "%s：保存先が変わっていた時は帯を出し、「保持」で戻した文を保存する",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        changeOutside(d.a, field, "outside.");

        const reopened = await openField(d.a, field);

        await waitFor(
          () => expect(shown(reopened, field)).toBe(draftText(field)),
          { timeout: 8_000 },
        );
        await waitFor(() => expect(banner(reopened, "keep")).not.toBeNull());
        expect(stored(d.a, field)).toBe("outside.");
        await act(async () => {
          fireEvent.click(banner(reopened, "keep")!);
        });
        await waitFor(() => expect(stored(d.a, field)).toBe(draftText(field)), {
          timeout: 8_000,
        });
      },
    );

    const centerTable = [
      ["要約", "summary"],
      ["メモ", "notes"],
    ] as const;

    /** 中央の本文を未保存にしてから、詳細欄に戻した下書きの帯を出す。 */
    async function bannerBesideCenter(field: RestoreField) {
      const d = seed();
      await leaveFailedDraft(d.a, field);
      changeOutside(d.a, field, "outside.");
      const center = await openTab(d.a);
      await type(center.editor, "[C]");
      const reopen = () => render(<CodexHost id={d.a} tab={tabOf(field)} />);
      const detail = reopen();
      await waitFor(() => expect(banner(detail, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });
      return { d, center, detail, reopen };
    }

    const noConflicts = () =>
      waitFor(
        () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        { timeout: 8_000 },
      );

    it.each(centerTable)(
      "%s：中央を開いていても帯は詳細欄だけに出て、再読み込みで中央の未保存の本文は残る",
      async (_name, field) => {
        const { d, center, detail } = await bannerBesideCenter(field);
        // 中央の帯の部品は試験の土台で空にしてあるので、中央と同じ鍵で描いて見る。
        const centerBanner = render(
          <ExternalEditConflictBanner nodeId={d.a} documentKey={d.key} />,
        );
        expect(banner(centerBanner, "reload")).toBeNull();

        await act(async () => {
          fireEvent.click(banner(detail, "reload")!);
        });

        await noConflicts();
        await waitFor(() => expect(shown(detail, field)).toBe("outside."), {
          timeout: 8_000,
        });
        expect(center.editor.state.doc.textContent).toBe("start.[C]");
        await act(async () => flushAllAutoSaves());
        expect(stored(d.a, "content")).toBe("start.[C]");
        expect(stored(d.a, field)).toBe("outside.");
      },
    );

    it.each(centerTable)(
      "%s：詳細欄の帯が出ている間も、中央の本文は保存される",
      async (_name, field) => {
        const { d } = await bannerBesideCenter(field);

        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });

        await waitFor(() => expect(stored(d.a, "content")).toBe("start.[C]"));
        expect(stored(d.a, field)).toBe("outside.");
      },
    );

    it.each(centerTable)(
      "%s：中央を開いたまま「保持」を選ぶと、戻した文と中央の本文の両方が保存される",
      async (_name, field) => {
        const { d, detail } = await bannerBesideCenter(field);

        await act(async () => {
          fireEvent.click(banner(detail, "keep")!);
        });

        await noConflicts();
        await waitFor(() => expect(stored(d.a, field)).toBe("[D]"), {
          timeout: 8_000,
        });
        await act(async () => flushAllAutoSaves());
        expect(stored(d.a, "content")).toBe("start.[C]");
        expect(stored(d.a, field)).toBe("[D]");
      },
    );

    it("戻した下書きは、保持の後の保存が失敗しても、次の保持で書く", async () => {
      const d = seed();
      await leaveFailedDraft(d.a, "summary");
      changeOutside(d.a, "summary", "outside.");
      const view = await openField(d.a, "summary");
      await waitFor(() => expect(banner(view, "keep")).not.toBeNull(), {
        timeout: 8_000,
      });
      // 1 回目の保持の後の保存は失敗させる。
      setFailing(["summary"], true);
      const toasts = h.toasts.length;
      await keepMineFrom(view);
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      setFailing(["summary"], false);
      expect(stored(d.a, "summary")).toBe("outside.");

      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: d.key,
          sceneId: d.a,
          domain: "codex",
          opType: "update",
          entityId: d.a,
        }),
      );
      await keepMineFrom(view);
      await waitFor(() => expect(stored(d.a, "summary")).toBe("[D]"), {
        timeout: 8_000,
      });
    });

    it("下書きの帯が出ている間は、同じ詳細欄のほかの欄も保存を止める", async () => {
      const d = seed();
      await leaveFailedDraft(d.a, "summary");
      changeOutside(d.a, "summary", "outside.");
      const view = await openField(d.a, "summary");
      await waitFor(() => expect(banner(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });

      await type(bodyEditor(view), "[N]");
      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });
      await sleep(2_300);

      expect(stored(d.a, "content")).toBe("start.");
    });

    const pushShared = (d: ReturnType<typeof seed>) =>
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: d.key,
          sceneId: d.a,
          domain: "codex",
          opType: "update",
          entityId: d.a,
        }),
      );

    it("下書きの帯は中央のタブの切替を止めず、外の衝突は止める", async () => {
      const { d } = await bannerBesideCenter("summary");
      useTabStore.setState({
        tabs: [codexTab(d.a)],
        activeTabId: codexTab(d.a).nodeId,
      });
      const blocked = () =>
        activeDocumentHasExternalConflict(useTabStore.getState(), 0);

      expect(blocked()).toBe(false);
      // 詳細欄の項目の切替は、今までどおり止める。
      expect(hasExternalEditConflictForId(d.a)).toBe(true);
      pushShared(d);
      expect(blocked()).toBe(true);
    });

    it("下書きの帯の間も、中央のタブは面を移せて、下書きと帯は残る", async () => {
      const { d, detail } = await bannerBesideCenter("summary");
      useTabStore.setState({
        tabs: [codexTab(d.a)],
        activeTabId: codexTab(d.a).nodeId,
        secondaryTabs: [],
        secondaryActiveTabId: null,
        secondaryGroupOpen: true,
        isLinearMode: false,
      });
      const moved = vi.fn();
      h.toasts.length = 0;

      moveTabAfterSave({ nodeId: d.a, fromGroup: 0, toGroup: 1 }, moved);

      await waitFor(() => expect(moved).toHaveBeenCalled());
      expect(h.toasts).toEqual([]);
      expect(stored(d.a, "summary")).toBe("outside.");
      await act(async () => {
        fireEvent.click(banner(detail, "keep")!);
      });
      await noConflicts();
      await waitFor(() => expect(stored(d.a, "summary")).toBe("[D]"), {
        timeout: 8_000,
      });
    });

    it("下書きの帯の間も、linear 表示への切替は通る", async () => {
      const { d } = await bannerBesideCenter("summary");
      useTabStore.setState({
        tabs: [codexTab(d.a)],
        activeTabId: codexTab(d.a).nodeId,
        secondaryTabs: [],
        secondaryActiveTabId: null,
        secondaryGroupOpen: true,
        isLinearMode: false,
      });

      await act(async () => toggleLinearModeAfterSave());

      expect(useTabStore.getState().isLinearMode).toBe(true);
      expect(stored(d.a, "summary")).toBe("outside.");
    });

    it("外の衝突の帯で「保持」を選ぶと、下書きの衝突も残らない", async () => {
      const { d, detail } = await bannerBesideCenter("summary");
      pushShared(d);

      await act(async () => {
        fireEvent.click(banner(detail, "keep")!);
      });

      await noConflicts();
      await waitFor(() => expect(stored(d.a, "summary")).toBe("[D]"), {
        timeout: 8_000,
      });
    });

    it("下書きの再読み込みの途中に外の書込みの衝突が出たら、そちらは残す", async () => {
      const { d, detail } = await bannerBesideCenter("summary");
      const read = gate();
      reads.hold = read.promise;
      await act(async () => {
        fireEvent.click(banner(detail, "reload")!);
      });

      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: d.key,
          sceneId: d.a,
          domain: "codex",
          opType: "update",
          entityId: d.a,
        }),
      );
      reads.hold = null;
      read.open();

      await waitFor(() => expect(shown(detail, "summary")).toBe("outside."), {
        timeout: 8_000,
      });
      await sleep(80);
      expect(
        useExternalWriteStore
          .getState()
          .conflicts.map((conflict) => conflict.documentKey),
      ).toEqual([d.key]);
    });

    it.each(centerTable)(
      "%s：帯の出た詳細欄を閉じると帯を片付け、開き直すとまた帯になる",
      async (_name, field) => {
        const { d, detail, reopen } = await bannerBesideCenter(field);

        detail.unmount();
        await noConflicts();
        const again = reopen();

        await waitFor(() => expect(banner(again, "reload")).not.toBeNull(), {
          timeout: 8_000,
        });
        expect(shown(again, field)).toBe("[D]");
        expect(stored(d.a, field)).toBe("outside.");
      },
    );

    it.each(
      centerTable.flatMap(([name, field]) =>
        (["keep", "reload"] as const).map(
          (choice) => [name, field, choice] as const,
        ),
      ),
    )(
      "%s（%s）：帯の出た詳細欄を閉じて開き直し %s で解くと、閉じる前の止まった保存も残らない",
      async (_name, field, choice) => {
        const { d, detail, reopen } = await bannerBesideCenter(field);
        detail.unmount();
        // 開き直すまでは、終了と切替の前の保存が止まる。下書きは書かれない。
        await expect(
          flushAllAutoSaves({ preexistingDraft: true }),
        ).rejects.toThrow();
        expect(stored(d.a, field)).toBe("outside.");
        const again = reopen();
        await waitFor(() => expect(banner(again, choice)).not.toBeNull(), {
          timeout: 8_000,
        });

        await act(async () => {
          fireEvent.click(banner(again, choice)!);
        });
        await noConflicts();

        await waitFor(
          async () => {
            await act(async () => flushAllAutoSaves());
          },
          { timeout: 8_000 },
        );
        expect(stored(d.a, field)).toBe(choice === "keep" ? "[D]" : "outside.");
      },
    );

    it.each(fieldTable)(
      "%s：帯で「DB から再読み込み」を選ぶと、戻した文を捨てる",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        changeOutside(d.a, field, "outside.");
        const reopened = await openField(d.a, field);
        await waitFor(() => expect(banner(reopened, "reload")).not.toBeNull(), {
          timeout: 8_000,
        });

        await waitFor(
          () => expect(shown(reopened, field)).toBe(draftText(field)),
          { timeout: 8_000 },
        );

        await act(async () => {
          fireEvent.click(banner(reopened, "reload")!);
        });

        await waitFor(
          () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
          { timeout: 8_000 },
        );
        // 表示も保存先の値になる（下書きが editor に残ると、打つと書き戻る）。
        await waitFor(() => expect(shown(reopened, field)).toBe("outside."), {
          timeout: 8_000,
        });
        await act(async () => flushAllAutoSaves());
        expect(stored(d.a, field)).toBe("outside.");
      },
    );

    it("中央のタブがその項目を持つ間は、本文は戻さず要約は戻す", async () => {
      const d = seed();
      await leaveFailedDraft(d.a, "content", "summary");
      const claim = claimCenterBody("codex", d.a);

      const reopened = render(<CodexHost id={d.a} />);

      await waitFor(() => expect(shown(reopened, "summary")).toBe("[D]"), {
        timeout: 8_000,
      });
      await sleep(80);
      expect(shown(reopened, "content")).toBe("start.");
      expect(stored(d.a, "content")).toBe("start.");
      act(() => claim.release());
    });

    it("本文と要約の両方が失敗した時は、両方戻る", async () => {
      const d = seed();
      await leaveFailedDraft(d.a, "content", "summary");

      const reopened = await openField(d.a, "content");

      await waitFor(
        () => {
          expect(shown(reopened, "summary")).toBe("[D]");
          expect(shown(reopened, "content")).toBe("start.[D]");
          expect(stored(d.a, "summary")).toBe("[D]");
          expect(stored(d.a, "content")).toBe("start.[D]");
        },
        { timeout: 8_000 },
      );
    });

    it("ほかの欄が外で変わって版が進んでいても、帯を出さずに戻す", async () => {
      const d = seed();
      await leaveFailedDraft(d.a, "content");
      changeOutside(d.a, "summary", "outside.");

      const reopened = await openField(d.a, "content");

      await waitFor(() => expect(stored(d.a, "content")).toBe("start.[D]"), {
        timeout: 8_000,
      });
      expect(shown(reopened, "content")).toBe("start.[D]");
      expect(stored(d.a, "summary")).toBe("outside.");
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    });

    it.each(fieldTable)(
      "%s：帯を出したまま閉じて開き直しても、戻した文と帯が残る",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        changeOutside(d.a, field, "outside.");
        const first = await openField(d.a, field);
        await waitFor(() => expect(banner(first, "keep")).not.toBeNull(), {
          timeout: 8_000,
        });
        first.unmount();

        const second = await openField(d.a, field);

        await waitFor(
          () => expect(shown(second, field)).toBe(draftText(field)),
          { timeout: 8_000 },
        );
        expect(banner(second, "keep")).not.toBeNull();
        expect(stored(d.a, field)).toBe("outside.");
        await act(async () => {
          fireEvent.click(banner(second, "keep")!);
        });
        await waitFor(() => expect(stored(d.a, field)).toBe(draftText(field)), {
          timeout: 8_000,
        });
      },
    );

    it.each(fieldTable)(
      "%s：開き直した欄で打った後に失敗が決まった下書きは、打った文に重ねない",
      async (_name, field) => {
        const d = seed();
        const first = await openField(d.a, field);
        const arrival = gate();
        h.holdArrival = arrival.promise;
        setFailing([field], true);
        await edit(first, field);
        first.unmount();

        const second = await openField(d.a, field);
        if (field === "summary") changeSummary(second, "[N]");
        else {
          await type(
            field === "content" ? bodyEditor(second) : noteEditor(second)!,
            "[N]",
          );
        }
        const typed = shown(second, field);
        const toasts = h.toasts.length;
        await act(async () => {
          arrival.open();
        });
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);

        await waitFor(() => expect(stored(d.a, field)).toBe(typed), {
          timeout: 8_000,
        });
        expect(shown(second, field)).toBe(typed);
        expect(typed).toContain("[N]");
        expect(typed).not.toContain("[D]");
      },
    );

    it.each(fieldTable)(
      "%s：戻して保存した後は、帯を出さずに続けて書ける",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        const reopened = await openField(d.a, field);
        await waitFor(() => expect(stored(d.a, field)).toBe(draftText(field)), {
          timeout: 8_000,
        });
        await sleep(80);

        if (field === "summary") changeSummary(reopened, "[N]");
        else {
          await type(
            field === "content" ? bodyEditor(reopened) : noteEditor(reopened)!,
            "[N]",
          );
        }
        const typed = shown(reopened, field);
        await act(async () => flushAllAutoSaves());

        expect(stored(d.a, field)).toBe(typed);
        expect(typed).toContain("[N]");
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      },
    );

    it.each(fieldTable)(
      "%s：再読み込みを読んでいる間に失敗が決まった下書きは移さず、次の開き直しで戻す",
      async (_name, field) => {
        const d = seed();
        const first = await openField(d.a, field);
        const arrival = gate();
        h.holdArrival = arrival.promise;
        setFailing([field], true);
        await edit(first, field);
        first.unmount();
        const second = await openField(d.a, field);
        const read = gate();
        reads.hold = read.promise;
        act(() =>
          useExternalWriteStore
            .getState()
            .bumpReloadNonce({ kind: "codex", id: d.a, phaseId: null }),
        );

        const toasts = h.toasts.length;
        await act(async () => arrival.open());
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);
        await sleep(80);
        reads.hold = null;
        await act(async () => read.open());
        await sleep(80);

        // 表示と保存先は食い違わない。
        expect(stored(d.a, field)).toBe(beforeText(field));
        expect(shown(second, field)).toBe(beforeText(field));
        second.unmount();

        await openField(d.a, field);
        await waitFor(() => expect(stored(d.a, field)).toBe(draftText(field)), {
          timeout: 8_000,
        });
      },
    );

    it("メモ：下書きが無くても、外の変更の再読み込みは表示に出て、打っても古い文に戻らない", async () => {
      const d = seed();
      const view = await openField(d.a, "notes");
      changeOutside(d.a, "notes", "outside.");

      act(() =>
        useExternalWriteStore
          .getState()
          .bumpReloadNonce({ kind: "codex", id: d.a, phaseId: null }),
      );

      await waitFor(() => expect(shown(view, "notes")).toBe("outside."), {
        timeout: 8_000,
      });
      await type(noteEditor(view)!, "[N]");
      await act(async () => flushAllAutoSaves());
      expect(stored(d.a, "notes")).toBe("outside.[N]");
    });

    it("本文：中央を閉じて読み直す間に失敗が決まった下書きは移さず、次の開き直しで戻す", async () => {
      const d = seed();
      const first = await openField(d.a, "content");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      h.failBody = true;
      await edit(first, "content");
      first.unmount();
      const second = await openField(d.a, "content");
      const read = gate();
      reads.hold = read.promise;
      const claim = claimCenterBody("codex", d.a);
      act(() => claim.takeOver());
      act(() => claim.release());

      const toasts = h.toasts.length;
      await act(async () => arrival.open());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      h.failBody = false;
      await sleep(80);
      expect(shown(second, "content")).toBe("start.");
      reads.hold = null;
      await act(async () => read.open());
      await sleep(80);
      expect(stored(d.a, "content")).toBe("start.");
      second.unmount();

      await openField(d.a, "content");
      await waitFor(() => expect(stored(d.a, "content")).toBe("start.[D]"), {
        timeout: 8_000,
      });
    });

    it.each(fieldTable)(
      "%s：戻した欄を外した後に保存先が変わると書かず、知らせは既存の日本語の文",
      async (_name, field) => {
        const d = seed();
        await leaveFailedDraft(d.a, field);
        setFailing([field], true);
        let toasts = h.toasts.length;
        const view = await openField(d.a, field);
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        toasts = h.toasts.length;
        view.unmount();
        await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
          timeout: 8_000,
        });
        setFailing([field], false);
        changeOutside(d.a, field, "outside.");
        h.toasts.length = 0;

        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });

        expect(stored(d.a, field)).toBe("outside.");
        expect(h.toasts).toContain(i18next.t("codex.store.editConflict"));
        expect(h.toasts.join()).not.toContain("changed since");
        // 下書きは残り、開き直すと欄に出て帯で選べる。
        const third = await openField(d.a, field);
        await waitFor(
          () => expect(shown(third, field)).toBe(draftText(field)),
          { timeout: 8_000 },
        );
        await waitFor(() => expect(banner(third, "keep")).not.toBeNull());
      },
    );
  },
);

describe(
  "保存できなかった Phase の文を、開き直した詳細欄に戻す（問 90）",
  { timeout: 35_000 },
  () => {
    type Field = "summary" | "content";
    const phaseTable = [
      ["要約", "summary"],
      ["本文", "content"],
    ] as const;
    const summaryBox = (view: View) =>
      view.container.querySelector(
        `textarea[placeholder="${i18next.t("codex.detail.phaseSummaryPlaceholder")}"]`,
      ) as HTMLTextAreaElement;
    const shown = (view: View, field: Field) =>
      field === "summary"
        ? summaryBox(view).value
        : bodyEditor(view).state.doc.textContent;
    const draft = (field: Field) =>
      field === "summary" ? "s0[S]" : "phase.[D]";

    async function edit(view: View, field: Field) {
      if (field === "summary") {
        act(() => {
          fireEvent.change(summaryBox(view), { target: { value: "s0[S]" } });
        });
      } else {
        await type(bodyEditor(view), "[D]");
      }
    }

    it("phase を切り替えて戻っても、保存できていない文が欄に出る", async () => {
      const d = seed();
      seedPhase(d.a);
      const view = await openDetail(d.a, "phase.");
      h.failPhase = true;
      await edit(view, "content");
      await edit(view, "summary");
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(1), {
        timeout: 8_000,
      });

      act(() => useTreeStore.setState({ activeSceneId: undefined }));
      await waitDetail(view, "start.", true);
      act(() => useTreeStore.setState({ activeSceneId: "scene-1" }));
      await sleep(200);

      for (const [, field] of phaseTable) {
        expect(shown(view, field)).toBe(draft(field));
      }
      // 切り替えて戻った後に打つと、下書きに足して保存する。
      h.failPhase = false;
      await typeMore(view, "summary");
      await typeMore(view, "content");
      await act(async () => flushAllAutoSaves());
      expect(stored("summary")).toBe("s0[S][N]");
      expect(stored("content")).toBe("phase.[D][N]");
    });

    const column = (field: Field) =>
      field === "summary" ? "summaryOverride" : "contentOverride";
    const stored = (field: Field) =>
      field === "summary"
        ? (h.phase!.summaryOverride as string)
        : plainText(h.phase!.contentOverride as string);
    const before = (field: Field) => (field === "summary" ? "s0" : "phase.");
    const phaseKey = (id: string) =>
      ({ kind: "codex", id, phaseId: "phase-1" }) satisfies DocumentKey;
    const button = (view: View, which: "keep" | "reload") =>
      view.container.querySelector(
        `[data-testid="external-edit-${which}"]`,
      ) as HTMLButtonElement | null;

    async function typeMore(view: View, field: Field) {
      if (field === "summary") {
        act(() => {
          fireEvent.change(summaryBox(view), {
            target: { value: `${summaryBox(view).value}[N]` },
          });
        });
      } else {
        await type(bodyEditor(view), "[N]");
      }
    }
    async function waitShown(view: View, field: Field, text: string) {
      await waitFor(() => expect(shown(view, field)).toBe(text), {
        timeout: 8_000,
      });
    }
    async function waitStored(field: Field, text: string) {
      await waitFor(() => expect(stored(field)).toBe(text), { timeout: 8_000 });
    }
    function reopen(id: string) {
      return render(<CodexHost id={id} />);
    }
    async function waitToast(from: number, count = 1) {
      await waitFor(
        () => expect(h.toasts.length).toBeGreaterThanOrEqual(from + count),
        { timeout: 8_000 },
      );
    }
    async function leaveFailedDraft(...fields: readonly Field[]) {
      const d = seed();
      seedPhase(d.a);
      const view = await openDetail(d.a, "phase.");
      h.failPhase = true;
      for (const field of fields) await edit(view, field);
      const toasts = h.toasts.length;
      view.unmount();
      await waitToast(toasts, fields.length);
      h.failPhase = false;
      return d;
    }
    function changeOutside(id: string, field: Field, text: string) {
      h.phase = {
        ...h.phase!,
        [column(field)]: field === "summary" ? text : pmDoc(text),
        version: Number(h.phase!.version) + 1,
      };
      act(() => {
        usePhaseStore.setState({
          phasesByEntry: { [id]: [h.phase as unknown as CodexEntryPhase] },
        });
      });
    }

    it.each(phaseTable)(
      "%s：開き直した欄に戻り、保存される。後は帯を出さずに続けて書ける",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        expect(stored(field)).toBe(before(field));

        const view = reopen(d.a);

        await waitShown(view, field, draft(field));
        await waitStored(field, draft(field));
        await sleep(80);
        await typeMore(view, field);
        const typed = shown(view, field)!;
        await act(async () => flushAllAutoSaves());
        expect(stored(field)).toBe(typed);
        expect(typed).toContain("[N]");
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        // 外れた欄の未保存の印も残らない。
        expect(
          useEditorSessionStore.getState().isDocumentDirty(phaseKey(d.a)),
        ).toBe(false);
      },
    );

    it.each(phaseTable)(
      "%s：先に phase の出ない場面で開いた欄でも、その phase が出た時に戻る",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        act(() => useTreeStore.setState({ activeSceneId: undefined }));
        const view = reopen(d.a);
        await waitDetail(view, "start.", true);
        await sleep(80);
        expect(stored(field)).toBe(before(field));

        act(() => useTreeStore.setState({ activeSceneId: "scene-1" }));

        await waitShown(view, field, draft(field));
        await waitStored(field, draft(field));
      },
    );

    it("要約と本文の両方が失敗した時は、両方戻る", async () => {
      const d = await leaveFailedDraft("summary", "content");

      const view = reopen(d.a);

      for (const [, field] of phaseTable) {
        await waitShown(view, field, draft(field));
        await waitStored(field, draft(field));
      }
      await act(async () => flushAllAutoSaves());
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    });

    it.each(phaseTable)(
      "%s：保存先が変わっていた時は帯を出し、「保持」で戻した文を保存する",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        changeOutside(d.a, field, "outside.");

        const view = reopen(d.a);

        await waitShown(view, field, draft(field));
        await waitFor(() => expect(button(view, "keep")).not.toBeNull());
        expect(stored(field)).toBe("outside.");
        await act(async () => {
          fireEvent.click(button(view, "keep")!);
        });
        await waitStored(field, draft(field));
      },
    );

    it.each(phaseTable)(
      "%s：帯で「DB から再読み込み」を選ぶと、戻した文を捨てて保存先を出す",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        changeOutside(d.a, field, "outside.");
        const view = reopen(d.a);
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

    it.each(phaseTable)(
      "%s：戻した欄を外した後に保存先が変わると書かず、知らせは既存の日本語の文",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        h.failPhase = true;
        let toasts = h.toasts.length;
        const view = reopen(d.a);
        await waitToast(toasts);
        toasts = h.toasts.length;
        view.unmount();
        await waitToast(toasts);
        h.failPhase = false;
        changeOutside(d.a, field, "outside.");
        h.toasts.length = 0;

        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });

        expect(stored(field)).toBe("outside.");
        expect(h.toasts).toContain(i18next.t("phase.editConflict"));
        expect(h.toasts.join()).not.toContain("changed since");
        const third = reopen(d.a);
        await waitShown(third, field, draft(field));
        await waitFor(() => expect(button(third, "keep")).not.toBeNull());
      },
    );

    it("中央のタブがその項目を持つ間は、本文は戻さず要約は戻す", async () => {
      const d = await leaveFailedDraft("summary", "content");
      const claim = claimCenterBody("codex", d.a);

      const view = reopen(d.a);

      await waitShown(view, "summary", draft("summary"));
      await sleep(80);
      expect(shown(view, "content")).toBe("phase.");
      expect(stored("content")).toBe("phase.");
      act(() => claim.release());
    });

    it.each(phaseTable)(
      "%s：開き直した欄で打った後に失敗が決まった下書きは、打った文に重ねない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await edit(first, field);
        // 保存を走らせたまま外し、着いた時には失敗させる。
        first.unmount();
        await sleep(100);
        const view = reopen(d.a);
        await waitShown(view, field, before(field));
        await typeMore(view, field);
        const typed = shown(view, field)!;

        h.failHeld = true;
        await act(async () => arrival.open());

        await waitStored(field, typed);
        await sleep(100);
        expect(shown(view, field)).toBe(typed);
        expect(typed).not.toContain("[D]");
        expect(typed).not.toContain("[S]");
      },
    );

    it.each(phaseTable)(
      "%s：帯で止まったまま閉じた欄の下書きを移した後は、元の AutoSave が残らない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        await edit(first, field);
        act(() =>
          useExternalWriteStore.getState().pushConflict({
            documentKey: phaseKey(d.a),
            sceneId: d.a,
            domain: "codex",
            opType: "codex.phase.update",
            entityId: d.a,
          }),
        );
        first.unmount();
        await sleep(50);

        const view = reopen(d.a);
        await waitShown(view, field, draft(field));
        await act(async () => {
          fireEvent.click(button(view, "keep")!);
        });
        await waitStored(field, draft(field));

        await act(async () => flushAllAutoSaves());
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      },
    );

    it.each(phaseTable)(
      "%s：保存の途中に打ち足した下書きも、帯を出さずに戻る",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await edit(first, field);
        await sleep(2_300);
        await typeMore(first, field);
        const typed = shown(first, field)!;
        // 1 回目は着き、打ち足した分の保存は失敗する。
        h.failPhase = true;
        const toasts = h.toasts.length;
        await act(async () => arrival.open());
        await waitStored(field, draft(field));
        await waitToast(toasts);
        first.unmount();
        await sleep(200);
        h.failPhase = false;

        const view = reopen(d.a);

        await waitShown(view, field, typed);
        await waitStored(field, typed);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      },
    );

    it.each(phaseTable)(
      "%s：再読み込みを読んでいる間に失敗が決まった下書きは移さず、次の開き直しで戻す",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await edit(first, field);
        first.unmount();
        await sleep(100);
        const second = reopen(d.a);
        await waitShown(second, field, before(field));
        const read = gate();
        h.phaseReadGate = read.promise;
        act(() =>
          useExternalWriteStore.getState().bumpReloadNonce(phaseKey(d.a)),
        );

        const toasts = h.toasts.length;
        h.failHeld = true;
        await act(async () => arrival.open());
        await waitToast(toasts);
        await sleep(80);
        expect(shown(second, field)).toBe(before(field));
        h.phaseReadGate = null;
        await act(async () => read.open());
        await sleep(80);
        expect(stored(field)).toBe(before(field));
        second.unmount();

        const third = reopen(d.a);
        await waitShown(third, field, draft(field));
        await waitStored(field, draft(field));
      },
    );

    it("本文：中央を閉じて読み直す間に失敗が決まった下書きは移さず、次の開き直しで戻す", async () => {
      const d = seed();
      seedPhase(d.a);
      const first = await openDetail(d.a, "phase.");
      const arrival = gate();
      h.holdArrival = arrival.promise;
      await edit(first, "content");
      first.unmount();
      await sleep(100);
      const second = reopen(d.a);
      await waitShown(second, "content", "phase.");
      const read = gate();
      reads.hold = read.promise;
      const claim = claimCenterBody("codex", d.a);
      act(() => claim.takeOver());
      act(() => claim.release());

      const toasts = h.toasts.length;
      h.failHeld = true;
      await act(async () => arrival.open());
      await waitToast(toasts);
      await sleep(80);
      expect(shown(second, "content")).toBe("phase.");
      reads.hold = null;
      await act(async () => read.open());
      await sleep(80);
      expect(stored("content")).toBe("phase.");
      second.unmount();

      const third = reopen(d.a);
      await waitShown(third, "content", draft("content"));
      await waitStored("content", draft("content"));
    });

    it.each(phaseTable)(
      "%s：開き直した欄で打って保存した後に失敗が決まった下書きは戻さない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await edit(first, field);
        first.unmount();
        await sleep(100);
        const view = reopen(d.a);
        await waitShown(view, field, before(field));
        await typeMore(view, field);
        const typed = shown(view, field)!;
        await waitStored(field, typed);

        h.failHeld = true;
        await act(async () => arrival.open());
        await sleep(300);

        expect(shown(view, field)).toBe(typed);
        expect(stored(field)).toBe(typed);
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      },
    );

    it.each(phaseTable)(
      "%s：戻した下書きが未保存の間に phase を切り替えて戻っても、古い下書きで置き換えない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await edit(first, field);
        first.unmount();
        await sleep(100);
        // 古い保存の決着前に打った 2 つ目の下書きも、失敗して外れる。
        const second = reopen(d.a);
        await waitShown(second, field, before(field));
        h.failPhase = true;
        await typeMore(second, field);
        const newer = shown(second, field)!;
        const toasts = h.toasts.length;
        second.unmount();
        await waitToast(toasts);
        h.failHeld = true;
        await act(async () => arrival.open());
        await sleep(200);
        const third = reopen(d.a);
        await waitShown(third, field, newer);

        act(() => useTreeStore.setState({ activeSceneId: undefined }));
        await waitDetail(third, "start.", true);
        act(() => useTreeStore.setState({ activeSceneId: "scene-1" }));
        await sleep(300);

        expect(shown(third, field)).toBe(newer);
      },
    );

    it("中央で同じ phase の本文を開いていても帯は詳細欄だけに出て、再読み込みで中央の未保存の本文は残る", async () => {
      const d = await leaveFailedDraft("summary");
      changeOutside(d.a, "summary", "outside.");
      const first = h.editors.length;
      render(
        <EditorPane
          nodeId={d.a}
          contentType="codex"
          groupIndex={0}
          onFocus={() => {}}
          phaseIdOverride="phase-1"
        />,
      );
      await waitTab(() => h.editors[first] as TiptapEditor, "phase.");
      const center = h.editors[first] as TiptapEditor;
      await type(center, "[C]");

      const view = reopen(d.a);
      await waitFor(() => expect(button(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });
      const centerBanner = render(
        <ExternalEditConflictBanner nodeId={d.a} documentKey={phaseKey(d.a)} />,
      );
      expect(button(centerBanner, "reload")).toBeNull();
      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });

      await waitFor(
        () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        { timeout: 8_000 },
      );
      await waitShown(view, "summary", "outside.");
      expect(center.state.doc.textContent).toBe("phase.[C]");
      await act(async () => flushAllAutoSaves());
      expect(stored("content")).toBe("phase.[C]");
      expect(stored("summary")).toBe("outside.");
    });

    /** 中央で同じ phase の本文を未保存にしてから、詳細欄に下書きの帯を出す。 */
    async function phaseBannerBesideCenter() {
      const d = await leaveFailedDraft("summary");
      changeOutside(d.a, "summary", "outside.");
      const first = h.editors.length;
      render(
        <EditorPane
          nodeId={d.a}
          contentType="codex"
          groupIndex={0}
          onFocus={() => {}}
          phaseIdOverride="phase-1"
        />,
      );
      await waitTab(() => h.editors[first] as TiptapEditor, "phase.");
      const center = h.editors[first] as TiptapEditor;
      await type(center, "[C]");
      const view = reopen(d.a);
      await waitFor(() => expect(button(view, "reload")).not.toBeNull(), {
        timeout: 8_000,
      });
      return { d, center, view };
    }
    const pushOther = (id: string, phaseId: string) =>
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: { kind: "codex", id, phaseId },
          sceneId: id,
          domain: "codex",
          opType: "codex.phase.update",
          entityId: id,
        }),
      );
    const conflictKeys = () =>
      useExternalWriteStore
        .getState()
        .conflicts.map((conflict) => conflict.documentKey);

    async function sharedPhaseBanner() {
      const { a } = seed();
      seedPhase(a);
      const center = await openTab(a, "phase.");
      const detail = await openDetail(a, "phase.", false);
      await type(center.editor, "[C]");
      await edit(detail, "summary");
      changeOutside(a, "summary", "outside summary");
      pushOther(a, "phase-1");
      expect(conflictKeys()).toEqual([phaseKey(a)]);
      return { a, detail, center, deliveries: keepMine.delivered.length };
    }

    it("保持の直送を終えた直後、中央の読み直しに届いた外の本文も再選択まで残す", async () => {
      const { a, detail, center, deliveries } = await sharedPhaseBanner();
      const read = gate();
      h.phaseReadGate = () => {
        if (keepMine.delivered.length === deliveries) return;
        h.phaseReadGate = null;
        return read.promise;
      };
      await act(async () => fireEvent.click(button(detail, "keep")!));
      await waitFor(() => expect(h.phaseReadGate).toBeNull());
      expect(stored("summary")).toBe("s0[S]");
      h.phase = {
        ...h.phase!,
        version: 3,
        contentOverride: pmDoc("late body"),
      };
      await act(async () => read.open());
      await waitFor(() => expect(button(detail, "keep")?.disabled).toBe(false));
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
      expect(stored("content")).toBe("late body");
      expect(center.editor.getText()).toBe("phase.[C]");
      expect(conflictKeys()).toEqual([phaseKey(a)]);
    });

    it.each([true, false])(
      "共有の帯だけで保持した概要の直送中に版が進む（本文の変更: %s）",
      async (bodyChanged) => {
        const { a, detail, center, deliveries } = await sharedPhaseBanner();
        const arrival = gate();
        h.holdArrival = arrival.promise;
        await act(async () => fireEvent.click(button(detail, "keep")!));
        await waitFor(() => expect(h.holdArrival).toBeNull());
        h.phase = {
          ...h.phase!,
          ...(bodyChanged ? { contentOverride: pmDoc("outside body") } : {}),
          label: "outside label",
          version: 2,
        };
        await act(async () => arrival.open());
        await waitStored("summary", "s0[S]");
        await waitFor(() =>
          expect(button(detail, "keep")?.disabled).not.toBe(true),
        );
        await act(async () => {
          if (bodyChanged) await expect(flushAllAutoSaves()).rejects.toThrow();
          else await flushAllAutoSaves();
        });
        expect(stored("content")).toBe(
          bodyChanged ? "outside body" : "phase.[C]",
        );
        expect(h.phase!.label).toBe("outside label");
        expect(center.editor.getText()).toBe("phase.[C]");
        expect(keepMine.delivered).toHaveLength(
          deliveries + (bodyChanged ? 0 : 1),
        );
        expect(conflictKeys()).toEqual(bodyChanged ? [phaseKey(a)] : []);
        if (bodyChanged) {
          expect(
            useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
          ).toBe(true);
          await keepMineFrom(detail);
          await act(async () => flushAllAutoSaves());
          expect(stored("content")).toBe("phase.[C]");
        }
      },
    );

    it.each([
      ["詳細欄だけの帯から", false],
      ["後から共有の帯も届いた時に", true],
    ])(
      "%s「保持」を一度押すと要約だけを保存し、中央で本文の選択を求める",
      async (_label, shared) => {
        const { a } = seed();
        seedPhase(a);
        const center = await openTab(a, "phase.");
        const centerBanner = render(
          <ExternalEditConflictBanner nodeId={a} documentKey={phaseKey(a)} />,
        );
        const detail = await openDetail(a, "phase.", false);
        await type(center.editor, "[C]");
        expect(
          useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
        ).toBe(true);

        h.phase = {
          ...h.phase!,
          summaryOverride: "outside summary",
          contentOverride: pmDoc("outside body"),
          version: 1,
        };
        await edit(detail, "summary");
        const draftKey = detailDraftKey(phaseKey(a));
        await waitFor(() => expect(button(detail, "keep")).not.toBeNull(), {
          timeout: 8_000,
        });
        expect(conflictKeys()).toEqual([draftKey]);
        expect(button(centerBanner, "keep")).toBeNull();
        expect(stored("summary")).toBe("outside summary");
        if (shared) {
          pushOther(a, "phase-1");
          expect(conflictKeys()).toEqual([draftKey, phaseKey(a)]);
        }

        await act(async () => fireEvent.click(button(detail, "keep")!));
        await waitStored("summary", "s0[S]");
        await waitFor(() =>
          expect(conflictKeys()).not.toContainEqual(draftKey),
        );
        await act(async () => flushAllAutoSaves().catch(() => {}));

        expect(stored("content")).toBe("outside body");
        expect(center.editor.state.doc.textContent).toBe("phase.[C]");
        expect(conflictKeys()).toEqual([phaseKey(a)]);
        expect(button(centerBanner, "keep")).not.toBeNull();
      },
    );

    describe("段階の衝突を中央リボンで解く", () => {
      beforeEach(async () => {
        const { EditorPaneRibbon } =
          await vi.importActual<typeof import("./EditorPaneRibbon")>(
            "./EditorPaneRibbon",
          );
        h.Ribbon = EditorPaneRibbon;
      });
      afterEach(() => {
        h.Ribbon = null;
      });

      describe.each(phaseTable)("別の Phase の再予約：B の%s", (_, field) => {
        const advance = (ms = 50) => act(() => vi.advanceTimersByTimeAsync(ms));
        afterEach(() => {
          vi.useRealTimers();
        });

        it.each([
          ["別欄の予約拒否", "下書き"],
          ["同欄の予約拒否", "下書き"],
          ["同じ巡回", "下書き"],
          ["同じ巡回・直接閉じる", "下書き"],
          ["同じ巡回", "中央"],
          ["同じ巡回", "詳細"],
          ["同じ巡回・読取り失敗", "中央"],
          ["同じ巡回・読取り失敗", "詳細"],
          ["同じ巡回・一覧読取り失敗", "下書き"],
          ["別欄の予約拒否・読取り失敗", "下書き"],
          ["同じ巡回・読取り失敗・保持", "下書き"],
          ["同じ巡回・読取り失敗・閉じ直し", "下書き"],
        ])("%s → %sで A を再読み込み後に自動保存", async (path, source) => {
          vi.useFakeTimers();
          const { a } = seed();
          seedPhase(a, true);
          const keyA = phaseKey(a);
          const keyB = { ...keyA, phaseId: "phase-2" };
          const dirty = useEditorSessionStore.getState().isDocumentDirty;
          let detail = reopen(a);
          await advance();
          const input = (f: Field, value: string) => {
            act(() => {
              if (f === "summary") {
                fireEvent.change(summaryBox(detail), { target: { value } });
              } else {
                bodyEditor(detail).commands.setContent(
                  JSON.parse(pmDoc(value)),
                );
              }
            });
            expect(shown(detail, f)).toBe(value);
          };
          const other = field === "summary" ? "content" : "summary";
          const rejected = path.includes("予約拒否");
          const failed = path.includes("読取り失敗");
          const first = path.startsWith("別欄") ? other : field;
          input(first, "捨てるA");
          const outside = {
            ...h.phase!,
            [column(first)]: first === "summary" ? "外A" : pmDoc("外A"),
            version: 1,
          };
          h.phase = outside;
          if (rejected) await advance(3000);
          expect(!!button(detail, "reload")).toBe(rejected);
          act(() => useTreeStore.getState().setActiveScene("scene-2"));
          await advance();
          expect(shown(detail, field)).toBe("B0");
          const lease = rejected
            ? quiescence.acquireQuiescenceLease("window-close")
            : null;
          const admission = vi.spyOn(
            quiescence,
            "canScheduleQuiescenceMutation",
          );
          try {
            input(field, "手元B");
            expect(admission).toHaveReturnedWith(!rejected);
          } finally {
            admission.mockRestore();
            lease?.release();
          }
          await advance(3000);
          expect(conflictKeys()).toEqual([detailDraftKey(keyA)]);
          expect(h.phaseWrites).toBe(0);
          expect(dirty(keyB)).toBe(true);

          // 詳細で両方を入力してから、中央を A に固定して共有の帯を出す。
          let target = detail;
          if (source !== "下書き") {
            const center = render(
              <EditorPane
                nodeId={a}
                contentType="codex"
                groupIndex={0}
                onFocus={() => {}}
                phaseIdOverride="phase-1"
              />,
            );
            await advance(200);
            pushOther(a, "phase-1");
            expect(button(center, "reload")).not.toBeNull();
            if (source === "中央") target = center;
          }
          if (failed) {
            const readId = path.includes("一覧") ? a : "phase-1";
            h.phaseReadGate = (params) => {
              if (!params?.includes(readId)) return;
              h.phaseReadGate = null;
              return Promise.reject(new Error("詳細の読取り失敗"));
            };
          }
          await act(async () => fireEvent.click(button(target, "reload")!));
          await advance();
          expect(h.phaseReadGate).toBeNull();
          expect(h.phaseWrites).toBe(0);
          const keep = path.includes("保持");
          if (failed) {
            if (rejected) {
              // 再選択待ちの A の空いていた欄を、B と一緒に送らない。
              act(() => useTreeStore.getState().setActiveScene("scene-1"));
              await advance();
              expect(shown(detail, first)).toBe("捨てるA");
              input(field, "Aの追記");
              act(() => useTreeStore.getState().setActiveScene("scene-2"));
            }
            await advance(3000);
            expect(conflictKeys()).toEqual([detailDraftKey(keyA)]);
            expect(dirty(keyA)).toBe(true);
            expect(h.phaseB!.version).toBe(0);
            expect(h.phaseWrites).toBe(0);
            expect(shown(detail, field)).toBe("手元B");
            expect(dirty(keyB)).toBe(true);
            if (path.includes("閉じ直し")) {
              detail.unmount();
              act(() => useTreeStore.getState().setActiveScene("scene-1"));
              detail = reopen(a);
              await advance();
              expect(shown(detail, first)).toBe("捨てるA");
              expect(button(detail, "reload")).not.toBeNull();
              act(() => useTreeStore.getState().setActiveScene("scene-2"));
              await advance(3000);
              expect(shown(detail, field)).toBe("手元B");
              expect(dirty(keyB)).toBe(true);
            }
            await act(async () => {
              await expect(flushAllAutoSaves()).rejects.toThrow();
            });
            expect(h.phaseWrites).toBe(0);
            await act(async () => {
              fireEvent.click(button(detail, keep ? "keep" : "reload")!);
            });
            await advance();
            expect(conflictKeys()).toEqual([]);
            expect(h.phaseWrites).toBe(0);
          }
          await advance(3000);
          expect(conflictKeys()).toEqual([]);
          expect(dirty(keyA)).toBe(false);
          expect(h.phaseB!.version).toBe(1);
          expect(h.phaseB![column(field)]).toContain("手元B");
          expect(h.phaseB![column(other)]).toBe(
            other === "summary" ? "B0" : pmDoc("B0"),
          );
          expect(dirty(keyB)).toBe(false);
          if (!path.includes("直接閉じる")) {
            await act(async () => flushAllAutoSaves());
          }
          detail.unmount();
          await advance(3000);
          const again = reopen(a);
          await advance(3000);
          expect(shown(again, field)).toBe("手元B");
          await act(async () => flushAllAutoSaves());
          expect(conflictKeys()).toEqual([]);
          if (keep) expect(stored(first)).toBe("捨てるA");
          else expect(h.phase).toEqual(outside);
          expect(h.phaseWrites).toBe(keep ? 2 : 1);
        });
      });

      describe("時期の概要：中央を開いた時の保存と帯（実物の中央）", () => {
        const advance = (ms = 50) => act(() => vi.advanceTimersByTimeAsync(ms));
        afterEach(() => {
          vi.useRealTimers();
        });

        /** 時期の概要の本文を持つ実物の中央（EditorPane）を立て、その editor を返す。 */
        const mountCenter = (a: string) => {
          const before = h.editors.length;
          render(
            <EditorPane
              nodeId={a}
              contentType="codex"
              groupIndex={0}
              onFocus={() => {}}
              phaseIdOverride="phase-1"
            />,
          );
          return () => h.editors[before] as TiptapEditor;
        };
        const centerText = (center: () => TiptapEditor) =>
          center().state.doc.textContent;
        const typeSummary = (view: View, value: string) => {
          act(() => {
            fireEvent.change(summaryBox(view), { target: { value } });
          });
        };
        /** 外の変更：DB の時期の概要を書き換えて版を進める（知らせは別に出す）。 */
        const outsideSummary = (text: string) => {
          h.phase = {
            ...h.phase!,
            summaryOverride: text,
            version: Number(h.phase!.version) + 1,
          };
        };
        const press = async (view: View, which: "keep" | "reload") => {
          const target = button(view, which);
          expect(target).not.toBeNull();
          await act(async () => {
            fireEvent.click(target!);
          });
        };
        const dirty = (a: string) =>
          useEditorSessionStore.getState().isDocumentDirty(phaseKey(a));
        const storedSummary = () => h.phase!.summaryOverride as string;
        const storedBody = () => plainText(h.phase!.contentOverride as string);
        /** 次の時期の読取り（項目の id の行）を 1 回だけ止める。止まった回数と解放を返す。 */
        const holdNextPhaseRead = (a: string) => {
          const held = gate();
          let started = 0;
          h.phaseReadGate = (params) => {
            if (!params?.includes(a)) return;
            started += 1;
            h.phaseReadGate = null;
            return held.promise;
          };
          return {
            started: () => started,
            release: () => act(async () => held.open()),
          };
        };

        /** 項目の読取り（一覧）を、開くまで全部止める。止めた順に数え、開く順を選べるようにする。 */
        const holdAllPhaseReads = (a: string) => {
          const held: Array<() => void> = [];
          h.phaseReadGate = (params) => {
            if (!params?.includes(a)) return;
            let open!: () => void;
            const response = new Promise<void>((resolve) => {
              open = resolve;
            });
            held.push(open);
            return response;
          };
          return {
            count: () => held.length,
            openAllExcept: (keep: number) =>
              act(async () => {
                held.forEach((open, i) => {
                  if (i !== keep) open();
                });
              }),
            openAll: () =>
              act(async () => {
                held.forEach((open) => open());
              }),
            stop: () => {
              h.phaseReadGate = null;
            },
          };
        };

        it("A1：送った X の返事の前に XY、返事の後に X へ戻し、外の変更を保持すると、画面の X を保存する", async () => {
          vi.useFakeTimers();
          const { a } = seed();
          seedPhase(a);
          const center = mountCenter(a);
          await advance(200);
          expect(centerText(center)).toBe("phase.");
          const detail = reopen(a);
          await advance();
          const reply = gate();
          typeSummary(detail, "X");
          h.holdReply = reply.promise;
          await advance(3000);
          expect(storedSummary()).toBe("X");
          typeSummary(detail, "XY");
          await act(async () => reply.open());
          await advance(50);
          typeSummary(detail, "X");
          outsideSummary("外の文");
          pushOther(a, "phase-1");
          await advance(5000);
          await press(detail, "keep");
          await advance(5000);
          expect(shown(detail, "summary")).toBe("X");
          expect(storedSummary()).toBe("X");
          expect(conflictKeys()).toEqual([]);
          expect(dirty(a)).toBe(false);
          expect(centerText(center)).toBe("phase.");
        });

        it("A2：保存の後に XY を打ち、自動保存の前に X へ戻し、外の変更を保持すると、画面の X を保存する", async () => {
          vi.useFakeTimers();
          const { a } = seed();
          seedPhase(a);
          const center = mountCenter(a);
          await advance(200);
          expect(centerText(center)).toBe("phase.");
          const detail = reopen(a);
          await advance();
          typeSummary(detail, "X");
          await advance(3000);
          expect(storedSummary()).toBe("X");
          typeSummary(detail, "XY");
          typeSummary(detail, "X");
          outsideSummary("外の文");
          pushOther(a, "phase-1");
          await advance(5000);
          await press(detail, "keep");
          await advance(5000);
          expect(shown(detail, "summary")).toBe("X");
          expect(storedSummary()).toBe("X");
          expect(conflictKeys()).toEqual([]);
          expect(dirty(a)).toBe(false);
          expect(centerText(center)).toBe("phase.");
        });

        it("B：保持の読取り中に閉じ直し、外れた読取りの後も、拒まれた下書きの帯を出し直して保持で保存する", async () => {
          vi.useFakeTimers();
          const { a } = seed();
          seedPhase(a);
          const center = mountCenter(a);
          await advance(200);
          expect(centerText(center)).toBe("phase.");
          let detail = reopen(a);
          await advance();
          const draft = detailDraftKey(phaseKey(a));
          outsideSummary("外の文");
          typeSummary(detail, "手元の文");
          await advance(3000);
          expect(conflictKeys()).toEqual([draft]);

          const kept = holdNextPhaseRead(a);
          await press(detail, "keep");
          await advance(50);
          expect(kept.started()).toBe(1);
          detail.unmount();

          detail = reopen(a);
          await advance(200);
          expect(conflictKeys()).toEqual([draft]);

          const reloaded = holdNextPhaseRead(a);
          await press(detail, "reload");
          await advance(50);
          expect(reloaded.started()).toBe(1);
          typeSummary(detail, "読む間の文");
          await reloaded.release();
          await kept.release();
          await advance(200);

          expect(conflictKeys()).toEqual([draft]);
          await press(detail, "keep");
          await advance(3000);
          expect(storedSummary()).toBe("読む間の文");
          expect(shown(detail, "summary")).toBe("読む間の文");
          expect(conflictKeys()).toEqual([]);
          expect(dirty(a)).toBe(false);
          expect(centerText(center)).toBe("phase.");
          expect(storedBody()).toBe("phase.");
        });

        it("T1：保持の読取りの途中で中央の読み直しが共有の鍵を外しても、保持が終わった後に下書きの帯を出し直さず、以後も自動保存する", async () => {
          vi.useFakeTimers();
          const { a } = seed();
          seedPhase(a);
          const center = mountCenter(a);
          await advance(200);
          expect(centerText(center)).toBe("phase.");
          const detail = reopen(a);
          await advance();
          typeSummary(detail, "手元の文");
          outsideSummary("外の文");
          pushOther(a, "phase-1");
          await advance(3000);
          expect(conflictKeys()).toContainEqual(phaseKey(a));

          const reads = holdAllPhaseReads(a);
          await press(detail, "reload");
          await advance(50);
          const reloadReads = reads.count();
          expect(reloadReads).toBeGreaterThan(0);
          await press(detail, "keep");
          await advance(50);
          // 保持の読取りは、再読み込みの読取りの後に始まる。それ以外（中央の読取り）を先に返す。
          await reads.openAllExcept(reloadReads);
          await advance(200);
          await reads.openAll();
          reads.stop();
          await advance(3000);

          expect(shown(detail, "summary")).toBe("手元の文");
          expect(storedSummary()).toBe("手元の文");
          expect(conflictKeys()).toEqual([]);
          expect(dirty(a)).toBe(false);
          expect(centerText(center)).toBe("phase.");
          typeSummary(detail, "手元の文・続き");
          await advance(3000);
          expect(storedSummary()).toBe("手元の文・続き");
        });
      });

      async function centerReloadsFirst(fromCenter = false, fail = false) {
        const { a, b } = seed();
        seedPhase(a);
        const center = await openTab(a, "phase.");
        const detail = await openDetail(a, "phase.", false);
        await type(center.editor, "[C]");
        await edit(detail, "summary");
        changeOutside(a, "content", "outside body");
        pushOther(a, "phase-1");
        const read = gate();
        // 中央と詳細の一覧は通し、詳細が破棄前に ID で確かめる行だけを保留する。
        h.phaseReadGate = (params) => {
          if (!params?.includes("phase-1")) return;
          h.phaseReadGate = null;
          return read.promise.then(() => {
            if (fail) throw new Error("詳細だけ読取り失敗");
          });
        };
        await act(async () => {
          fireEvent.click(button(fromCenter ? center.view : detail, "reload")!);
        });
        await waitFor(() => {
          expect(h.phaseReadGate).toBeNull();
          expect(center.editor.getText()).toBe("outside body");
          expect(conflictKeys()).not.toContainEqual(phaseKey(a));
        });
        expect(
          useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
        ).toBe(true);
        const release = () => act(async () => read.open());
        const checkStored = async (unresolved = false) => {
          await act(async () => {
            if (unresolved) await expect(flushAllAutoSaves()).rejects.toThrow();
            else await flushAllAutoSaves();
          });
          expect(stored("content")).toBe("outside body");
          expect(stored("summary")).toBe("s0");
          expect(h.phaseWrites).toBe(0);
        };
        return { a, b, detail, release, checkStored };
      }

      it.each(["詳細", "中央"])(
        "中央先行：%sから選んだ再読み込みの破棄対象を送らない",
        async (source) => {
          const { a, detail, release, checkStored } = await centerReloadsFirst(
            source === "中央",
          );
          await release();
          await sleep(1200);
          await checkStored();
          expect(conflictKeys()).toEqual([]);
          expect(shown(detail, "summary")).toBe("s0");
          expect(
            useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
          ).toBe(false);
          detail.unmount();
          const again = await openDetail(a, "outside body", false);
          await checkStored();
          expect(shown(again, "summary")).toBe("s0");
          await typeMore(again, "summary");
          await act(async () => flushAllAutoSaves());
          expect(stored("summary")).toBe("s0[N]");
        },
      );

      it("中央先行：共有の帯が消えてプレビューへ移っても破棄を完了する", async () => {
        const { a, detail, release, checkStored } = await centerReloadsFirst();
        act(() => useCodexStore.getState().setPreviewPhase(a, "__base__"));
        expect(summaryBox(detail)).toBeNull();
        await release();
        await checkStored();
        expect(
          useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
        ).toBe(false);
        act(() => useCodexStore.getState().setPreviewPhase(a, null));
        expect(shown(detail, "summary")).toBe("s0");
        detail.unmount();
        const again = await openDetail(a, "outside body", false);
        expect(shown(again, "summary")).toBe("s0");
        await checkStored();
      });

      it.each(["追記", "読取り失敗", "追記後に閉じる", "項目を切替"])(
        "中央先行：読取り中の%sでは閉じ直しても再選択まで未保存",
        async (path) => {
          const failed = path === "読取り失敗";
          const { a, b, detail, release, checkStored } =
            await centerReloadsFirst(false, failed);
          const changed = path.startsWith("追記");
          if (changed) {
            await typeMore(detail, "summary");
            await sleep(1200);
            await checkStored(true);
          }
          const early = path === "追記後に閉じる" || path === "項目を切替";
          if (!early) {
            await release();
            expect(button(detail, "keep")).not.toBeNull();
            await checkStored(true);
          }
          if (path === "項目を切替") {
            detail.rerender(<CodexHost id={b} />);
            await waitDetail(detail, "other.", true);
            detail.rerender(<CodexHost id={a} />);
          } else {
            detail.rerender(<></>);
            detail.rerender(<CodexHost id={a} />);
          }
          await waitDetail(detail, "outside body", false);
          if (early) await release();
          await checkStored(true);
          const text = changed ? "s0[S][N]" : "s0[S]";
          expect(shown(detail, "summary")).toBe(text);
          expect(
            useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
          ).toBe(true);
          expect(button(detail, "keep")).not.toBeNull();
          await keepMineFrom(detail);
          await act(async () => flushAllAutoSaves());
          expect(stored("summary")).toBe(text);
          expect(stored("content")).toBe("outside body");
          expect(conflictKeys()).toEqual([]);
        },
      );

      it.each([true, false])(
        "中央先行：遅い詳細の完了で同じ鍵の次の衝突と下書きを消さない（追記 %s）",
        async (changed) => {
          const { a, detail, release, checkStored } =
            await centerReloadsFirst();
          pushOther(a, "phase-1");
          const next = useExternalWriteStore.getState().conflicts.at(-1);
          if (changed) await typeMore(detail, "summary");
          const text = shown(detail, "summary");
          await release();
          await checkStored(true);
          expect(useExternalWriteStore.getState().conflicts).toContain(next);
          expect(shown(detail, "summary")).toBe(text);
          expect(
            useEditorSessionStore.getState().isDocumentDirty(phaseKey(a)),
          ).toBe(true);
          detail.unmount();
          const again = await openDetail(a, "outside body", false);
          expect(shown(again, "summary")).toBe(text);
          await checkStored(true);
        },
      );

      async function rejectSummary(
        a: string,
        editor: TiptapEditor,
        detail: View,
      ) {
        await type(editor, "[C]");
        h.phase = {
          ...h.phase!,
          summaryOverride: "outside summary",
          contentOverride: pmDoc("outside body"),
          version: 1,
        };
        await edit(detail, "summary");
        await waitFor(
          () => expect(conflictKeys()).toEqual([detailDraftKey(phaseKey(a))]),
          { timeout: 8_000 },
        );
      }

      it.each([
        ["編集中の内容を保持", "keep", "phase.[C]"],
        ["DB から再読み込み", "reload", "outside body"],
      ] as const)(
        "詳細欄の保持後、中央で「%s」を選んでから打ち足した本文も保存する",
        async (_label, choice, text) => {
          const { a } = seed();
          seedPhase(a);
          const center = await openTab(a, "phase.");
          const detail = await openDetail(a, "phase.", false);
          await rejectSummary(a, center.editor, detail);
          expect(button(center.view, choice)).toBeNull();

          await act(async () => fireEvent.click(button(detail, "keep")!));
          await waitFor(
            () => {
              expect(conflictKeys()).toEqual([phaseKey(a)]);
              expect(button(center.view, choice)).not.toBeNull();
            },
            { timeout: 8_000 },
          );
          expect(stored("summary")).toBe("s0[S]");
          expect(stored("content")).toBe("outside body");

          await act(async () => fireEvent.click(button(center.view, choice)!));
          await waitFor(() => expect(conflictKeys()).toEqual([]), {
            timeout: 8_000,
          });
          await act(async () => flushAllAutoSaves());
          expect(center.editor.getText()).toBe(text);
          expect(stored("content")).toBe(text);
          expect(stored("summary")).toBe("s0[S]");

          await type(center.editor, "[N]");
          await act(async () => flushAllAutoSaves());
          expect(stored("content")).toBe(`${text}[N]`);
          expect(stored("summary")).toBe("s0[S]");
          expect(button(center.view, choice)).toBeNull();
        },
      );

      it("段階を読み直す途中で広い中央を外すと、開き直した中央は選択肢を出し、「戻す」を選ぶと帯つきで稿が戻る", async () => {
        const { a } = seed();
        seedPhase(a);
        const entry = useCodexStore.getState().selectedEntry!;
        const centerPane = (
          <EditorPane
            nodeId={a}
            contentType="codex"
            groupIndex={0}
            onFocus={() => {}}
            phaseIdOverride="phase-1"
          />
        );
        const ready = vi.fn();
        const details = (center: "mounted" | "none" | "preparing") => (
          <CodexDetailContent
            entry={entry}
            center={center}
            onCenterReady={ready}
            onDelete={() => {}}
          />
        );
        const center = render(centerPane);
        const editor = () => h.editors[0] as TiptapEditor;
        await waitTab(editor, "phase.");
        const detail = render(details("mounted"));
        await rejectSummary(a, editor(), detail);

        const read = gate();
        const priorDeliveries = keepMine.delivered.length;
        h.phaseReadGate = () => {
          if (keepMine.delivered.length === priorDeliveries) return;
          h.phaseReadGate = null;
          return read.promise;
        };
        await act(async () => fireEvent.click(button(detail, "keep")!));
        await waitFor(() => expect(h.phaseReadGate).toBeNull());
        expect(stored("summary")).toBe("s0[S]");
        expect(conflictKeys()).toEqual([detailDraftKey(phaseKey(a))]);

        center.unmount();
        detail.rerender(details("none"));
        expect(center.container).toBeEmptyDOMElement();
        await keepMineInStandaloneEditor(phaseKey(a));
        expect(keepMine.delivered).toHaveLength(priorDeliveries + 1);
        expect(conflictKeys()).toEqual([detailDraftKey(phaseKey(a))]);
        await act(async () => read.open());
        await waitFor(() => expect(conflictKeys()).toEqual([phaseKey(a)]));
        await waitDetail(detail, "outside body", true);
        expect(collectEditorRecoveryDrafts()).toMatchObject([
          { documentId: a, plainText: "phase.[C]" },
        ]);

        detail.rerender(details("preparing"));
        await waitFor(() => expect(ready).toHaveBeenCalled());
        detail.rerender(details("mounted"));
        const first = h.editors.length;
        const reopened = render(centerPane);
        // 開き直した中央は、未保存の稿があるので、選ぶまで打てず選択肢を出す
        // （この試験の EditorPaneViewport は模擬なので、渡った選択肢を自分で描く）。
        const offered = await waitFor(
          () => {
            const choice = (
              h.titles.at(-1) as unknown as
                | { loadFailure?: { choice?: ReactNode } }
                | undefined
            )?.loadFailure?.choice;
            expect(choice).toBeTruthy();
            return choice;
          },
          { timeout: 10_000 },
        );
        const chooser = render(<>{offered}</>);
        await act(async () => {
          fireEvent.click(
            chooser.getByRole("button", {
              name: i18next.t("sceneLoad.restoreDraft"),
            }),
          );
        });
        await waitTab(() => h.editors[first] as TiptapEditor, "phase.[C]");
        expect(button(reopened, "keep")).not.toBeNull();
        expect(stored("content")).toBe("outside body");
        expect(stored("summary")).toBe("s0[S]");
        await act(async () => {
          await expect(
            flushAllAutoSaves({ preexistingDraft: true }),
          ).rejects.toThrow();
        });
        expect(collectEditorRecoveryDrafts()).toMatchObject([
          { documentId: a, plainText: "phase.[C]" },
        ]);
      });
    });

    it("中央が同じ phase を持つ時に「保持」を選ぶと、戻した要約と中央の本文の両方が残る", async () => {
      const { center, view } = await phaseBannerBesideCenter();

      await act(async () => {
        fireEvent.click(button(view, "keep")!);
      });

      await waitFor(() => expect(conflictKeys()).toEqual([]), {
        timeout: 8_000,
      });
      await waitFor(() => expect(stored("summary")).toBe("s0[S]"), {
        timeout: 8_000,
      });
      await act(async () => flushAllAutoSaves());
      expect(center.state.doc.textContent).toBe("phase.[C]");
      expect(stored("content")).toBe("phase.[C]");
      expect(stored("summary")).toBe("s0[S]");
    });

    it("下書きの帯の再読み込みの途中に外の衝突が出たら、そちらは残す", async () => {
      const { d, view } = await phaseBannerBesideCenter();
      const read = gate();
      h.phaseReadGate = read.promise;
      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });

      pushOther(d.a, "phase-1");
      h.phaseReadGate = null;
      read.open();

      await waitShown(view, "summary", "outside.");
      await sleep(80);
      expect(conflictKeys()).toEqual([phaseKey(d.a)]);
    });

    it("ほかの phase の外の衝突があれば先に出し、解いた後も下書きの帯は出る", async () => {
      const { d, view } = await phaseBannerBesideCenter();
      pushOther(d.a, "phase-other");
      await sleep(80);

      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });

      await waitFor(() =>
        expect(conflictKeys()).toEqual([{ ...phaseKey(d.a), draftOnly: true }]),
      );
    });

    it("欄を閉じると、ほかの phase の下書きの衝突も残らない", async () => {
      const { d, view } = await phaseBannerBesideCenter();
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: {
            kind: "codex",
            id: d.a,
            phaseId: "phase-other",
            draftOnly: true,
          },
          sceneId: d.a,
          domain: "codex",
          opType: "codex.phase.update",
          entityId: d.a,
        }),
      );

      view.unmount();

      await waitFor(() => expect(conflictKeys()).toEqual([]));
    });

    it.each(phaseTable)(
      "%s：ほかの phase の帯で「DB から再読み込み」を選んでも、戻した下書きは保存される",
      async (_name, field) => {
        const d = await leaveFailedDraft(field);
        h.failPhase = true;
        const toasts = h.toasts.length;
        const view = reopen(d.a);
        await waitShown(view, field, draft(field));
        await waitToast(toasts);
        h.failPhase = false;
        act(() =>
          useExternalWriteStore.getState().pushConflict({
            documentKey: { kind: "codex", id: d.a, phaseId: "phase-other" },
            sceneId: d.a,
            domain: "codex",
            opType: "codex.phase.update",
            entityId: d.a,
          }),
        );
        await waitFor(() => expect(button(view, "reload")).not.toBeNull());
        await act(async () => {
          fireEvent.click(button(view, "reload")!);
        });
        await waitFor(() =>
          expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        );

        await act(async () => flushAllAutoSaves());

        expect(stored(field)).toBe(draft(field));
      },
    );

    it.each(phaseTable)(
      "%s：phase を切り替えている間に保存先が変わった下書きは、帯なしで上書きしない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const view = await openDetail(d.a, "phase.");
        h.failPhase = true;
        const toasts = h.toasts.length;
        await edit(view, field);
        await waitToast(toasts);
        act(() => useTreeStore.setState({ activeSceneId: undefined }));
        await waitDetail(view, "start.", true);
        h.failPhase = false;
        changeOutside(d.a, field, "outside.");

        act(() => useTreeStore.setState({ activeSceneId: "scene-1" }));
        await waitShown(view, field, draft(field));
        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });

        expect(stored(field)).toBe("outside.");
        await waitFor(() => expect(button(view, "keep")).not.toBeNull());
        await act(async () => {
          fireEvent.click(button(view, "keep")!);
        });
        await waitStored(field, draft(field));
      },
    );

    async function reloadOtherPhaseBanner(view: View, entryId: string) {
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: { kind: "codex", id: entryId, phaseId: "phase-other" },
          sceneId: entryId,
          domain: "codex",
          opType: "phase.update",
          entityId: "phase-other",
        }),
      );
      await waitFor(() => expect(button(view, "reload")).not.toBeNull());
      await act(async () => {
        fireEvent.click(button(view, "reload")!);
      });
      await waitFor(() =>
        expect(useExternalWriteStore.getState().conflicts).toEqual([]),
      );
    }

    it.each(phaseTable)(
      "%s：打っただけの下書きも、ほかの phase の帯の再読み込みの後に保存される",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const view = await openDetail(d.a, "phase.");
        h.failPhase = true;
        const toasts = h.toasts.length;
        await edit(view, field);
        await waitToast(toasts);
        h.failPhase = false;

        await reloadOtherPhaseBanner(view, d.a);
        await act(async () => flushAllAutoSaves());

        expect(stored(field)).toBe(draft(field));
      },
    );

    it.each(phaseTable)(
      "%s：開いた欄の裏で保存先が変わった後に打った下書きは、開き直しても帯なしで上書きしない",
      async (_name, field) => {
        const d = seed();
        seedPhase(d.a);
        const first = await openDetail(d.a, "phase.");
        changeOutside(d.a, field, "outside.");
        await sleep(200);
        const displayed = shown(first, field);
        const toasts = h.toasts.length;
        await typeMore(first, field);
        const typed = shown(first, field)!;
        await waitToast(toasts);
        first.unmount();
        await sleep(200);

        const view = reopen(d.a);
        await sleep(800);

        // 打つ前の欄が保存先の値を出していなければ、利用者が選ぶまで書かない。
        if (displayed !== "outside.") {
          expect(stored(field)).toBe("outside.");
          expect(shown(view, field)).toBe(typed);
          expect(button(view, "keep")).not.toBeNull();
        }
      },
    );
  },
);

describe("帯の「DB から再読み込み」と下書き", () => {
  const summaryOf = (view: View) =>
    summaryText(
      view.container.querySelector<HTMLElement>(
        '[data-testid="codex-detail-summary"]',
      )!,
    );
  const pressReload = async (view: View) => {
    const button = view.container.querySelector(
      '[data-testid="external-edit-reload"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(button);
    });
  };

  async function holdReload(key: DocumentKey, trigger?: () => void) {
    const started = gate();
    const read = gate();
    reads.hold = read.promise;
    reads.onHold = started.open;
    if (trigger) trigger();
    else act(() => useExternalWriteStore.getState().bumpReloadNonce(key));
    await started.promise;
    return read;
  }

  it.each([
    { field: "aliases", storage: "aliases", tab: "details", survives: true },
    {
      field: "excluded-aliases",
      storage: "excludedAliases",
      tab: "tracking",
      survives: true,
    },
    {
      field: "reading-0",
      storage: "readings",
      tab: "tracking",
      survives: true,
    },
    {
      field: "reading-0",
      storage: "readings",
      tab: "tracking",
      survives: false,
    },
    {
      field: "codex-hero-reading",
      storage: "readings",
      tab: "details",
      survives: false,
    },
  ])(
    "$field（表記と代表読みが安定=$survives）の読み直し",
    async ({ field, storage, tab, survives }) => {
      const d = seed();
      const detail = await openDetail(d.a);
      if (tab === "tracking")
        fireEvent.click(detail.getByTestId("codex-hero-reading-manage"));
      const hero = field === "codex-hero-reading";
      const renamed = !survives && !hero;
      const outside =
        storage === "readings"
          ? { [renamed ? "外の名前" : d.a]: ["外の読み"] }
          : ["外の値"];
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        ...(renamed ? { name: "外の名前" } : {}),
        summary: "外の要約",
        [storage]: JSON.stringify(outside),
        version: 1,
      });
      const read = await holdReload(d.key);
      if (!hero) fireEvent.click(detail.getByTestId(`${field}-add-button`));
      const input = detail.getByTestId(`${field}-input`) as HTMLInputElement;
      act(() => input.focus());
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "打った値" } });
      fireEvent(
        input,
        Object.assign(createEvent.compositionEnd(input), { data: "打った値" }),
      );
      reads.hold = null;
      await act(async () => read.open());
      if (!survives) {
        expect(detail.getByTestId(`${field}-input`)).toBe(input);
        expect(input.value).toBe("打った値");
        expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
        return;
      }
      expect(detail.getByTestId(`${field}-input`)).toBe(input);
      expect(input.value).toBe("打った値");
      expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() =>
        expect(JSON.parse(h.rows.get(d.a)![storage] as string)).toEqual(
          storage === "readings"
            ? { [d.a]: ["外の読み", "打った値"] }
            : ["外の値", "打った値"],
        ),
      );
    },
  );

  it.each(["name", "aliases"])(
    "既存の共有の帯では %s の blur が新しい版で確定する",
    async (field) => {
      const d = seed();
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        aliases: field === "aliases" ? '["元の別名"]' : "[]",
        readings: JSON.stringify({ [d.a]: ["もと"] }),
      });
      act(() =>
        useCodexStore.setState({
          entries: [...h.rows.values()] as unknown as CodexEntry[],
        }),
      );
      const detail = await openDetail(d.a);
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        name: "外の名前",
        aliases: '["外の別名"]',
        readings: JSON.stringify({ 外の名前: ["そと"] }),
        version: 1,
      });
      act(() => {
        useExternalWriteStore.getState().pushConflict({
          documentKey: d.key,
          sceneId: d.a,
          domain: "codex",
          opType: "codex.update",
          entityId: d.a,
        });
        announcePersistedBinding(
          d.key,
          createEditorInstanceId("peer"),
          { kind: "codex", id: d.a, phaseId: null, loadedVersion: 1 },
          undefined,
          undefined,
          undefined,
          0,
        );
      });
      if (field === "aliases")
        fireEvent.click(detail.getByTestId("aliases-add-button"));
      const input = detail.getByTestId(
        field === "name" ? "codex-detail-name" : "aliases-input",
      );
      act(() => input.focus());
      fireEvent.change(input, { target: { value: "打った値" } });
      const reload = detail.getByTestId("external-edit-reload");
      act(() => reload.focus());
      await pressReload(detail);
      await waitFor(() =>
        expect(detail.queryByTestId("external-edit-conflict")).toBeNull(),
      );
      expect(h.saves).toContainEqual({
        fields: field === "name" ? ["name", "readings"] : ["aliases"],
        base: 1,
        ok: true,
        body: null,
      });
      expect(h.rows.get(d.a)![field]).toBe(
        field === "name" ? "打った値" : '["元の別名","打った値"]',
      );
      if (field === "name") {
        expect(JSON.parse(h.rows.get(d.a)!.readings as string)).toEqual({
          打った値: ["もと"],
        });
      }
    },
  );

  const notifyOutside = (key: DocumentKey) => {
    let result: ReturnType<typeof notifySameRendererDocumentWrite> | undefined;
    act(() => {
      result = notifySameRendererDocumentWrite(key, {
        domain: "codex",
        opType: "codex.update",
      });
    });
    return result;
  };

  it.each([
    { field: "name", inputId: "codex-detail-name" },
    { field: "readings", inputId: "codex-hero-reading-input" },
    { field: "aliases", inputId: "aliases-input" },
  ])(
    "$field：下書きの帯の「保持」にフォーカスを移してから押すと保存される",
    async ({ field, inputId }) => {
      const d = seed();
      const detail = await openDetail(d.a);
      const typed = "手元の値";
      const name = detail.getByTestId("codex-detail-name");
      // 別名の入力だけでは帯が出ないので、先に名前の衝突で帯を出す。
      const trigger = field === "aliases" ? name : detail.getByTestId(inputId);
      act(() => trigger.focus());
      fireEvent.change(trigger, { target: { value: typed } });
      const outsideName = field === "readings" ? d.a : "外の名前";
      const outside = {
        ...h.rows.get(d.a)!,
        name: outsideName,
        ...(field === "readings"
          ? { readings: JSON.stringify({ [d.a]: ["外の読み"] }) }
          : {}),
        ...(field === "aliases" ? {} : { aliases: '["外の別名"]' }),
        version: 1,
      };
      h.rows.set(d.a, outside);
      expect(notifyOutside(d.key)).toBe("reload");
      const keep = await detail.findByTestId("external-edit-keep");
      if (field === "aliases") {
        fireEvent.change(name, { target: { value: d.a } });
        fireEvent.click(detail.getByTestId("aliases-add-button"));
        const alias = detail.getByTestId(inputId);
        act(() => alias.focus());
        fireEvent.change(alias, { target: { value: typed } });
      }
      const input = detail.getByTestId(inputId) as
        | HTMLInputElement
        | HTMLTextAreaElement;
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe(typed);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      expect(h.saves).toEqual([]);

      await act(async () => keep.focus());
      expect(document.activeElement).toBe(keep);
      expect(h.saves).toEqual([
        { fields: [field], base: 0, ok: false, body: null },
      ]);
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        { documentKey: detailDraftKey(d.key) },
      ]);
      await keepMineFrom(detail);
      await act(async () => flushAllAutoSaves({ preexistingDraft: true }));

      expect(h.saves).toContainEqual({
        fields: [field],
        base: 1,
        ok: true,
        body: null,
      });
      const stored = h.rows.get(d.a)!;
      expect(stored.name).toBe(field === "name" ? typed : outsideName);
      expect(stored.aliases).toBe(
        field === "aliases" ? JSON.stringify([typed]) : outside.aliases,
      );
      if (field === "aliases") {
        expect(
          detail.getByRole("button", { name: `Remove ${typed}` }),
        ).toBeTruthy();
      } else {
        expect(detail.getByTestId(inputId)).toHaveValue(typed);
      }
      if (field === "readings") {
        expect(stored.readings).toBe(JSON.stringify({ [d.a]: [typed] }));
      }
    },
  );

  describe.each([false, true])(
    "代表読みの下書き（読み直し失敗=%s）",
    (fail) => {
      it.each(["変換を取り消す", "打って元に戻す", "打ったまま"])(
        "%s",
        async (edit) => {
          const d = seed();
          const detail = await openDetail(d.a);
          const input = detail.getByTestId(
            "codex-hero-reading-input",
          ) as HTMLInputElement;
          const original = input.value;
          act(() => input.focus());
          if (edit === "変換を取り消す") {
            fireEvent.compositionStart(input);
            fireEvent(
              input,
              Object.assign(createEvent.compositionEnd(input), { data: "" }),
            );
          } else {
            fireEvent.change(input, { target: { value: "手元の読み" } });
            if (edit === "打って元に戻す")
              fireEvent.change(input, { target: { value: original } });
          }
          h.rows.set(d.a, {
            ...h.rows.get(d.a)!,
            readings: JSON.stringify({ [d.a]: ["外の読み"] }),
            version: 1,
          });
          const read = await holdReload(d.key, () =>
            expect(notifyOutside(d.key)).toBe("reload"),
          );
          reads.fail = fail;
          reads.hold = null;
          await act(async () => read.open());
          if (edit === "打ったまま") {
            expect(input.value).toBe("手元の読み");
            expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
          } else {
            expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
            expect(input.value).toBe(fail ? original : "外の読み");
          }
          if (fail) expect(h.toasts.length).toBeGreaterThan(0);
          expect(document.activeElement).toBe(input);
          expect(h.saves).toEqual([]);
        },
      );
    },
  );

  it("名前が外で変わらなければ入力を保ち、他の欄だけ読み直す", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    const read = await holdReload(d.key);
    const name = detail.getByTestId("codex-detail-name") as HTMLTextAreaElement;
    act(() => name.focus());
    fireEvent.change(name, { target: { value: "手元の名前" } });
    reads.hold = null;
    await act(async () => read.open());
    expect(name.value).toBe("手元の名前");
    expect(summaryOf(detail)).toBe("外の要約");
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
  });

  it.each([
    { external: "summary", fail: false },
    { external: "name", fail: false },
    { external: "summary", fail: true },
  ] as const)(
    "読み直しの間に確定した名前は帯になって残る（外で変わった欄=$external、読みの失敗=$fail）",
    async ({ external, fail }) => {
      const d = seed();
      const detail = await openDetail(d.a);
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        [external]: "外の値",
        version: 1,
      });
      const read = await holdReload(d.key);
      const name = detail.getByTestId(
        "codex-detail-name",
      ) as HTMLTextAreaElement;
      act(() => name.focus());
      fireEvent.change(name, { target: { value: "手元の名前" } });
      act(() => name.blur());
      reads.fail = fail;
      reads.hold = null;
      await act(async () => read.open());
      await sleep(100);
      expect(name.value).toBe("手元の名前");
      expect(h.rows.get(d.a)![external]).toBe("外の値");
      expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();

      // 「保持」を選べば、確定した名前は保存される。
      reads.fail = false;
      await act(async () => {
        fireEvent.click(
          detail.getByTestId("external-edit-keep") as HTMLButtonElement,
        );
      });
      await waitFor(() => expect(h.rows.get(d.a)!.name).toBe("手元の名前"));
    },
  );

  it("中央で変換して文が入った後の外の書込みは、読み直さず帯になり、打った文が残る", async () => {
    const d = seed();
    const { editor } = await openTab(d.a);
    act(() => {
      fireEvent.compositionStart(editor.view.dom);
    });
    await type(editor, "へんかん");
    const typed = editor.state.doc.textContent;
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    expect(notifyOutside(d.key)).toBe("conflict");
    await sleep(100);
    expect(editor.state.doc.textContent).toBe(typed);
  });

  it("中央の読み直しの往復の間は打てない（変換中の文が読んだ値に置き換わらない）", async () => {
    const d = seed();
    const { editor } = await openTab(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    const read = await holdReload(d.key);
    expect(editor.isEditable).toBe(false);
    reads.hold = null;
    await act(async () => read.open());
    await waitFor(() => expect(editor.isEditable).toBe(true));
  });

  it("名前を元に戻してフォーカスを残しても、外の名前が帯なしで当たる", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    const name = detail.getByTestId("codex-detail-name") as HTMLTextAreaElement;
    act(() => name.focus());
    fireEvent.change(name, { target: { value: "手元の名前" } });
    fireEvent.change(name, { target: { value: d.a } });
    h.rows.set(d.a, { ...h.rows.get(d.a)!, name: "外の名前", version: 1 });
    expect(notifyOutside(d.key)).toBe("reload");
    await waitFor(() => expect(name.value).toBe("外の名前"));
    expect(document.activeElement).toBe(name);
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
    expect(h.saves).toEqual([]);
  });

  it.each([false, true])(
    "名前の衝突中も次の外書き込みで名前は残る（共有の帯=%s）",
    async (shared) => {
      const d = seed();
      const detail = await openDetail(d.a);
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        name: "外の名前",
        aliases: '["外の別名"]',
        version: 1,
      });
      const first = await holdReload(d.key);
      const name = detail.getByTestId(
        "codex-detail-name",
      ) as HTMLTextAreaElement;
      act(() => name.focus());
      fireEvent.change(name, { target: { value: "手元の名前" } });
      act(() =>
        announcePersistedBinding(d.key, createEditorInstanceId("peer"), {
          kind: "codex",
          id: d.a,
          phaseId: null,
          loadedVersion: 1,
        }),
      );
      reads.hold = null;
      await act(async () => first.open());
      expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        name: "次の外の名前",
        version: 2,
      });
      if (shared) {
        act(() =>
          useExternalWriteStore.getState().pushConflict({
            documentKey: d.key,
            sceneId: d.a,
            domain: "codex",
            opType: "codex.update",
            entityId: d.a,
          }),
        );
      } else {
        const second = await holdReload(d.key, () =>
          expect(notifyOutside(d.key)).toBe("reload"),
        );
        reads.hold = null;
        await act(async () => second.open());
        expect(useExternalWriteStore.getState().conflicts).toMatchObject([
          { documentKey: detailDraftKey(d.key) },
        ]);
      }
      expect(name.value).toBe("手元の名前");
      const reload = detail.getByTestId("external-edit-reload");
      act(() => reload.focus());
      expect(document.activeElement).toBe(reload);
      await pressReload(detail);
      await waitFor(() => expect(name.value).toBe("次の外の名前"));
      expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
      expect(h.rows.get(d.a)!.name).toBe("次の外の名前");
      expect(h.saves.filter(({ ok }) => ok)).toEqual([]);
    },
  );

  it("外部書き込み後、帯へフォーカスを移すと古い版での別名確定が拒まれる", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    h.rows.set(d.a, {
      ...h.rows.get(d.a)!,
      aliases: '["外の別名"]',
      summary: "外の要約",
      version: 1,
    });
    const read = await holdReload(d.key);
    changeSummary(detail, "手元の要約");
    fireEvent.click(detail.getByTestId("aliases-add-button"));
    const alias = detail.getByTestId("aliases-input");
    act(() => alias.focus());
    fireEvent.change(alias, { target: { value: "手元の別名" } });
    reads.hold = null;
    await act(async () => read.open());
    const reload = detail.getByTestId("external-edit-reload");
    act(() => reload.focus());
    expect(document.activeElement).toBe(reload);
    await pressReload(detail);
    await waitFor(() => expect(summaryOf(detail)).toBe("外の要約"));
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
    expect(h.rows.get(d.a)!.aliases).toBe('["外の別名"]');
    expect(h.saves).toEqual([
      { fields: ["aliases"], base: 0, ok: false, body: null },
    ]);
  });

  it.each(["summary", "content", "notes"])(
    "下書きの帯が出た %s は次の外書き込みも衝突になる",
    async (field) => {
      const d = seed();
      const detail =
        field === "notes"
          ? render(<CodexHost id={d.a} tab="research" />)
          : await openDetail(d.a);
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        [field]: field === "summary" ? "外の値" : pmDoc("外の値"),
        version: 1,
      });
      const read = await holdReload(d.key);
      if (field === "summary") changeSummary(detail, "手元の要約");
      else await type(bodyEditor(detail), "[D]");
      reads.hold = null;
      await act(async () => read.open());
      expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
      expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(
        true,
      );
      const shown =
        field === "summary"
          ? summaryOf(detail)
          : bodyEditor(detail).state.doc.textContent;
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        [field]: field === "summary" ? "次の外の値" : pmDoc("次の外の値"),
        version: 2,
      });
      expect(notifyOutside(d.key)).toBe("conflict");
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        { documentKey: detailDraftKey(d.key) },
        { documentKey: d.key },
      ]);
      expect(
        field === "summary"
          ? summaryOf(detail)
          : bodyEditor(detail).state.doc.textContent,
      ).toBe(shown);
    },
  );

  it("読み直し中に始めた変換を取り消すと、外の要約が帯なしで当たる", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    const read = await holdReload(d.key);
    const editor = bodyEditor(detail).view.dom;
    fireEvent.compositionStart(editor);
    fireEvent(
      editor,
      Object.assign(createEvent.compositionEnd(editor), { data: "" }),
    );
    reads.hold = null;
    await act(async () => read.open());
    expect(summaryOf(detail)).toBe("外の要約");
    expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(false);
    expect(bodyEditor(detail).state.doc.textContent).toBe("start.");
    expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
    expect(h.saves).toEqual([]);
  });

  it("応答後に変換を取り消し、空の下書きを保持しても外の値を上書きしない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    const outside = {
      ...h.rows.get(d.a)!,
      summary: "外の要約",
      content: pmDoc("外の本文"),
      notes: "外のメモ",
      version: 1,
    };
    h.rows.set(d.a, outside);
    const read = await holdReload(d.key);
    const editor = bodyEditor(detail).view.dom;
    fireEvent.compositionStart(editor);
    reads.hold = null;
    await act(async () => read.open());
    fireEvent(
      editor,
      Object.assign(createEvent.compositionEnd(editor), { data: "" }),
    );
    expect(summaryOf(detail)).toBe("");
    expect(useExternalWriteStore.getState().conflicts).toMatchObject([
      { documentKey: detailDraftKey(d.key) },
    ]);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    expect(h.saves).toEqual([]);

    await keepMineFrom(detail);
    await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
    expect.soft(h.saves).toEqual([]);
    expect.soft(h.rows.get(d.a)).toEqual(outside);
    expect.soft(summaryOf(detail)).toBe("外の要約");

    changeSummary(detail, summaryOf(detail) + "＋打鍵");
    await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
    expect(h.rows.get(d.a)).toEqual({
      ...outside,
      summary: pmDoc("外の要約＋打鍵"),
      version: 2,
    });
    expect(h.saves).toMatchObject([{ fields: ["summary"], base: 1, ok: true }]);
  });

  it("HEAD 比較：要約を打ってから外で書き、閉じて全保存すると版で拒否し復元できる", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    detail.unmount();
    await act(async () => {
      await expect(
        flushAllAutoSaves({ preexistingDraft: true }),
      ).rejects.toThrow();
    });
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    expect(h.saves).toContainEqual({
      fields: ["summary"],
      base: 0,
      ok: false,
      body: null,
    });
    const again = await openDetail(d.a);
    await waitFor(() => expect(summaryOf(again)).toBe("手元の要約"));
  });

  it.each(["入力なし", "読み直し前の下書き", "読み直し中の入力"])(
    "寿命：%sで閉じても、保存と下書きの復旧ができる",
    async (edit) => {
      const d = seed();
      const detail = await openDetail(d.a);
      if (edit === "読み直し前の下書き") changeSummary(detail, "手元の要約");
      h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
      const read = await holdReload(d.key);
      reads.hold = null;
      try {
        if (edit === "読み直し中の入力") changeSummary(detail, "手元の要約");
        detail.unmount();
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        if (edit === "入力なし") {
          await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
          expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
          expect(h.saves).toEqual([]);
          return;
        }
        await act(async () => {
          await expect(
            flushAllAutoSaves({ preexistingDraft: true }),
          ).rejects.toThrow();
        });
        expect(h.rows.get(d.a)!.summary).toBe("外の要約");
        const saves = edit === "読み直し中の入力";
        if (saves) {
          expect(h.saves).toContainEqual({
            fields: ["summary"],
            base: 0,
            ok: false,
            body: null,
          });
        } else expect(h.saves).toEqual([]);

        const again = await openDetail(d.a);
        await waitFor(() => expect(summaryOf(again)).toBe("手元の要約"));
        await again.findByTestId("external-edit-conflict");
        const attempts = h.saves.length;
        await pressReload(again);
        await waitFor(() => expect(summaryOf(again)).toBe("外の要約"));
        expect(again.queryByTestId("external-edit-conflict")).toBeNull();
        await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
        expect(h.saves).toHaveLength(attempts);
      } finally {
        reads.hold = null;
        reads.onHold = null;
        await act(async () => read.open());
      }
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it.each([false, true])(
    "寿命：読み直しを待たず、別の項目を保存できる（再利用=%s）",
    async (reuse) => {
      const d = seed();
      const detail = render(<CodexHost id={d.a} reuse={reuse} />);
      await waitDetail(detail, "start.", true);
      h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
      const read = await holdReload(d.key);
      try {
        detail.rerender(<CodexHost id={d.b} reuse={reuse} />);
        reads.hold = null;
        changeSummary(detail, "次の項目の要約");
        await act(async () => flushAllAutoSaves({ preexistingDraft: true }));
      } finally {
        reads.hold = null;
        reads.onHold = null;
        await act(async () => read.open());
      }
      expect(summaryOf(detail)).toBe("次の項目の要約");
      expect(summaryDisplay(h.rows.get(d.b)!.summary as string)).toBe(
        "次の項目の要約",
      );
      expect(h.rows.get(d.a)!.summary).toBe("外の要約");
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it("寿命：2 回目の読みが終わる前に打つと、どちらの応答でも下書きが残る", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "1 回目", version: 1 });
    const first = await holdReload(d.key);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "2 回目", version: 2 });
    const second = await holdReload(d.key);
    try {
      reads.hold = null;
      changeSummary(detail, "2 回目の読みの途中の要約");
      await act(async () => second.open());
      expect(detail.getByTestId("external-edit-conflict")).toBeTruthy();
    } finally {
      reads.hold = null;
      reads.onHold = null;
      await act(async () => {
        first.open();
        second.open();
      });
    }
    expect(summaryOf(detail)).toBe("2 回目の読みの途中の要約");
    expect(h.rows.get(d.a)!.summary).toBe("2 回目");
    await pressReload(detail);
    await waitFor(() => expect(summaryOf(detail)).toBe("2 回目"));
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
  });

  it.each([
    { scenario: "自動再読み込み中の要約", edit: "summary" },
    { scenario: "自動再読み込み中の変換開始", edit: "composition" },
    {
      scenario: "自動再読み込み中に開始して確定した変換",
      edit: "compositionEnded",
    },
    {
      scenario: "自動再読み込み前から続き、読みの途中で確定した変換",
      edit: "compositionAlreadyActive",
    },
    {
      scenario: "自動再読み込み中に入力なし（中央のライブ同期のみ）",
      edit: "none",
    },
    { scenario: "帯からの再読み込み中の未確定の名前", edit: "name" },
  ])(
    "$scenario",
    async ({ edit }) => {
      const d = seed();
      const detail = await openDetail(d.a);
      const name = detail.getByTestId(
        "codex-detail-name",
      ) as HTMLTextAreaElement;
      const editor = bodyEditor(detail).view.dom;
      const read = gate();
      let readStarted = false;
      h.rows.set(d.a, {
        ...h.rows.get(d.a)!,
        name: "外の名前",
        summary: "外の要約",
        version: 1,
      });
      const draftKey = detailDraftKey(d.key);

      if (edit === "compositionAlreadyActive") {
        fireEvent.compositionStart(editor);
      }
      reads.hold = read.promise;
      reads.onHold = () => {
        readStarted = true;
      };
      try {
        if (edit === "name") {
          act(() => {
            useExternalWriteStore.getState().pushConflict({
              documentKey: draftKey,
              sceneId: d.a,
              domain: "codex",
              opType: "codex.update",
              entityId: d.a,
            });
          });
          await pressReload(detail);
        } else {
          act(() => useExternalWriteStore.getState().bumpReloadNonce(d.key));
        }
        await waitFor(() => expect(readStarted).toBe(true));

        if (edit === "summary") {
          changeSummary(detail, "読込中の要約");
          act(() => {
            announcePersistedBinding(d.key, createEditorInstanceId("peer"), {
              kind: "codex",
              id: d.a,
              phaseId: null,
              loadedVersion: 1,
            });
          });
          await sleep(1_200);
        }
        if (edit === "name") {
          fireEvent.change(name, { target: { value: "読込中の名前" } });
        }
        if (edit === "composition" || edit === "compositionEnded") {
          fireEvent.compositionStart(editor);
        }
        if (
          edit === "compositionEnded" ||
          edit === "compositionAlreadyActive"
        ) {
          // happy-dom のイベント生成では data が落ちる。
          fireEvent(
            editor,
            Object.assign(createEvent.compositionEnd(editor), { data: "確定" }),
          );
        }
        if (edit === "none") {
          act(() => {
            useSceneContentStore
              .getState()
              .setLiveContent(d.key, JSON.parse(pmDoc("中央の本文")), 0);
          });
          await waitFor(() =>
            expect(bodyEditor(detail).state.doc.textContent).toBe("中央の本文"),
          );
        }
      } finally {
        reads.hold = null;
        reads.onHold = null;
        await act(async () => read.open());
      }

      expect(h.rows.get(d.a)!.summary).toBe("外の要約");
      expect(h.saves).toEqual([]);
      if (edit === "none") {
        expect(summaryOf(detail)).toBe("外の要約");
        expect(detail.queryByTestId("external-edit-conflict")).toBeNull();
        return;
      }
      expect(summaryOf(detail)).toBe(edit === "summary" ? "読込中の要約" : "");
      expect(name.value).toBe(edit === "name" ? "読込中の名前" : d.a);
      if (edit === "summary")
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      expect(detail.queryByTestId("external-edit-conflict")).not.toBeNull();
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        { documentKey: draftKey },
      ]);
    },
    10_000,
  );

  it("読みに失敗しても下書きは残り、欄を開き直すと戻る", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    pushOutsideWrite(d);
    reads.fail = true;
    await pressReload(detail);
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    reads.fail = false;
    expect(summaryOf(detail)).toBe("手元の要約");
    detail.unmount();
    const again = await openDetail(d.a, "outside.");
    await waitFor(() => expect(summaryOf(again)).toBe("手元の要約"));
  }, 30_000);

  it("読みに失敗した後に中央が帯を消して版だけ届いても、古い下書きで外の値を上書きしない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    // 外が同じ要約を書き、帯が出る。
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: d.key,
        sceneId: d.a,
        domain: "codex",
        opType: "update",
        entityId: d.a,
      });
    });
    reads.fail = true;
    await pressReload(detail);
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    reads.fail = false;
    // 中央の側は読めて本文を保存した：版だけが届き、共有の帯が消える。
    h.rows.set(d.a, { ...h.rows.get(d.a)!, version: 2 });
    act(() => {
      announcePersistedBinding(d.key, createEditorInstanceId("peer"), {
        kind: "codex",
        id: d.a,
        phaseId: null,
        loadedVersion: 2,
      });
      useExternalWriteStore.getState().shiftConflict(d.key);
    });
    await act(async () => {
      await sleep(2_500);
    });
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    expect(summaryOf(detail)).toBe("手元の要約");
    expect(
      detail.container.querySelector('[data-testid="external-edit-conflict"]'),
    ).not.toBeNull();
  }, 30_000);

  it("読みが遅い間に中央が帯を消して版が届いても、外の値を上書きしない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: d.key,
        sceneId: d.a,
        domain: "codex",
        opType: "update",
        entityId: d.a,
      });
    });
    let release = () => {};
    reads.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await pressReload(detail);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, version: 2 });
    act(() => {
      announcePersistedBinding(d.key, createEditorInstanceId("peer"), {
        kind: "codex",
        id: d.a,
        phaseId: null,
        loadedVersion: 2,
      });
      useExternalWriteStore.getState().shiftConflict(d.key);
    });
    // 自動保存の待ち時間より長く読みを止める。
    await act(async () => {
      await sleep(2_500);
    });
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    reads.hold = null;
    await act(async () => {
      release();
      await sleep(300);
    });
    await waitFor(() => expect(summaryOf(detail)).toBe("外の要約"));
    expect(
      detail.container.querySelector('[data-testid="external-edit-conflict"]'),
    ).toBeNull();
  }, 30_000);

  it("読み始めの下書きが読んでいる間に保存できた時は、失敗しても帯を残さない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    let release = () => {};
    h.holdArrival = new Promise<void>((resolve) => {
      release = resolve;
    });
    changeSummary(detail, "手元の要約");
    await waitFor(() => expect(h.holdArrival).toBeNull(), { timeout: 4_000 });
    reads.fail = true;
    await act(async () => {
      useExternalWriteStore.getState().bumpReloadNonce(d.key);
      await sleep(50);
      release();
    });
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    reads.fail = false;
    expect(summaryDisplay(h.rows.get(d.a)!.summary as string)).toBe(
      "手元の要約",
    );
    expect(
      detail.container.querySelector('[data-testid="external-edit-conflict"]'),
    ).toBeNull();
  }, 30_000);

  it("本文を書いた後の版づくりの最中は下書きに数えず、失敗しても帯を出さない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    let finish = () => {};
    // 前の試験の呼出しが残ると、今回の版づくりを待たずに進む。
    vi.mocked(createRevision).mockClear();
    vi.mocked(createRevision).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(null as never);
        }),
    );
    await type(bodyEditor(detail), "[D]");
    await waitFor(() => expect(createRevision).toHaveBeenCalled(), {
      timeout: 5_000,
    });
    reads.fail = true;
    await act(async () => {
      useExternalWriteStore.getState().bumpReloadNonce(d.key);
      await sleep(100);
    });
    await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
    reads.fail = false;
    expect(
      detail.container.querySelector('[data-testid="external-edit-conflict"]'),
    ).toBeNull();
    await act(async () => finish());
  }, 30_000);

  it("読めた時は下書きを捨て、開き直しても戻らず、書かない", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    pushOutsideWrite(d);
    await pressReload(detail);
    await waitFor(() => expect(summaryOf(detail)).toBe(""));
    detail.unmount();
    const again = await openDetail(d.a, "outside.");
    await sleep(2_500);
    expect(summaryOf(again)).toBe("");
    expect(h.saves).toEqual([]);
  }, 30_000);
});
