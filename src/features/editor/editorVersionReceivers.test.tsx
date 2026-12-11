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
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";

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
        () => {
          keepMine.delivered.push(registration);
          return handler();
        },
        ...rest,
      );
    },
  };
});

/** 項目の読みに、残り回数だけ古い行を返す。 */
const oldEntry = vi.hoisted(() => ({ row: null as unknown, left: 0 }));
/** 項目の読みを待たせる（再読み込みの途中を作る）。 */
const reads = vi.hoisted(() => ({ hold: null as null | Promise<void> }));
vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/codex/api")>();
  return {
    ...actual,
    getCodexEntry: async (
      ...args: Parameters<typeof actual.getCodexEntry>
    ): ReturnType<typeof actual.getCodexEntry> => {
      const latest = await actual.getCodexEntry(...args);
      if (reads.hold) await reads.hold;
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
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import type { DocumentKey } from "./document/documentKey";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveScene,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore } from "./tabStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { keepMineInStandaloneEditor } from "./standaloneKeepMine";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { CodexDetailContent } from "@/features/codex/components/CodexDetailContent";
import { useRenamePropagationStore } from "@/features/codex/rename/renamePropagationStore";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntry } from "@/features/codex/api";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { codexEntries, codexEntryPhases } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { __resetAnnouncerForTest } from "@/lib/a11y/announcer";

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
  /** 書込みの直後、読み直しの前に 1 回だけ走らせる外の書込み。 */
  afterWrite: null as null | ((id: string) => void),
  rows: new Map<string, Row>(),
  phase: null as null | Row,
  phaseB: null as null | Row,
  phaseWrites: [] as string[][],
  /** 次の保存を、版の照合の前（DB に届く前）で待たせる。 */
  holdArrival: null as null | Promise<void>,
  /** 本文を運ぶ保存を失敗させる。 */
  failBody: false,
  failField: null as null | string,
  /** この項目の本文を運ぶ保存だけを失敗させる。 */
  failBodyFor: null as null | string,
  failPhase: false,
  failHeld: false,
  onRead: null as null | ((sql: string) => void),
  /** Phase の読みを待たせる（再読み込みの途中を作る）。 */
  phaseReadGate: null as Promise<void> | null,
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
        h.onRead?.(sql);
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: PROJECT_ID }] } };
        }
        if (h.phase && /from "codex_entry_phases"/.test(sql)) {
          if (h.phaseReadGate) await h.phaseReadGate;
          const phases = [h.phase, h.phaseB].filter((row) => row !== null);
          return {
            ok: true,
            value: {
              rows: phases.map((row) => columnsOf(codexEntryPhases, row)),
            },
          };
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
        h.phaseWrites.push(Object.keys(args.payload));
        const { summaryOverride, contentOverride, baseVersion } = args.payload;
        const version = Number(h.phase.version);
        if (Number(baseVersion) !== version) {
          return { ok: false, error: "phase version conflict" };
        }
        h.phase = {
          ...h.phase,
          ...(summaryOverride !== undefined ? { summaryOverride } : {}),
          ...(contentOverride !== undefined ? { contentOverride } : {}),
          version: version + 1,
        };
        return { ok: true, value: null };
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
          "contextMode",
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
        const external = h.afterWrite;
        h.afterWrite = null;
        external?.(id);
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
  useGlobalHistoryStore.getState().clear();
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

function CodexHost({ id, tab }: { id: string; tab?: string }) {
  // 製品の詳細欄は、検索で一覧から外れても選んでいる項目を出し続ける。
  const entry = useCodexStore(
    (s) =>
      s.entries.find((e) => e.id === id) ??
      (s.selectedEntry?.id === id ? s.selectedEntry : undefined),
  );
  return entry ? (
    <CodexDetailContent
      key={entry.id}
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

const summaryField = (view: View) =>
  view.container.querySelector(
    '[data-testid="codex-detail-summary"]',
  ) as HTMLTextAreaElement;

function changeSummary(view: View, value: string) {
  const field = summaryField(view);
  expect(field.readOnly).toBe(false);
  act(() => {
    fireEvent.change(field, { target: { value } });
  });
}

const bodySaves = () => h.saves.filter((s) => s.fields.includes("content"));

afterEach(async () => {
  for (const open of opens.splice(0)) open();
  h.failBody = false;
  h.failField = null;
  h.failBodyFor = null;
  h.failPhase = false;
  h.afterWrite = null;
  h.failHeld = false;
  h.phaseReadGate = null;
  h.onRead = null;
  h.holdArrival = null;
  oldEntry.left = 0;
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
  h.phaseWrites.length = 0;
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

/** 指定の項目に、いまの場面で有効な Phase（本文の上書きあり）を置く。 */
function seedPhase(entryId: string) {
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
  useTreeStore.setState({ activeSceneId: "scene-1" });
  usePhaseStore.setState({
    phasesByEntry: { [entryId]: [h.phase as unknown as CodexEntryPhase] },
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
}

describe("版通知の受け手: 項目", () => {
  it("B4 段階を開いた中央で改名した後も、詳細欄の別名が保存できる", async () => {
    const d = seed(150);
    seedPhase(d.a);
    const detail = await openDetail(d.a, "phase.");
    const tab = await openTab(d.a, "phase.");
    // 題の欄は差し替えの面なので、欄に渡る props を使う。
    const pane = () =>
      paneMockState.titles.filter((t) => t.editor === tab.editor).at(-1)!;
    act(() => pane().handleTitleEditStart());
    act(() => pane().setTitleDraft("新しい名前"));
    await act(() => pane().handleTitleSave());
    await waitFor(() => expect(h.rows.get(d.a)!.name).toBe("新しい名前"));
    await sleep(100);
    // 段階の間も項目の行を書く欄（別名）で確かめる。
    fireEvent.click(detail.getByTestId("aliases-add-button"));
    const alias = detail.getByTestId("aliases-input");
    act(() => alias.focus());
    fireEvent.change(alias, { target: { value: "詳細欄の別名" } });
    await act(async () => alias.blur());
    await waitFor(
      () => expect(h.rows.get(d.a)!.aliases).toContain("詳細欄の別名"),
      { timeout: 8_000 },
    );
    expect(h.toasts).toHaveLength(0);
  }, 30_000);

  it.each([false, true])(
    "中央の題で改名した後、詳細欄の名前に触れて離れても改名は戻らない（打ちかけ=%s）",
    async (typing) => {
      const d = seed(150);
      const detail = await openDetail(d.a);
      const tab = await openTab(d.a);
      const name = () =>
        detail.getByTestId("codex-detail-name") as HTMLInputElement;
      if (typing) {
        fireEvent.change(name(), { target: { value: "打ちかけ" } });
      }
      const pane = () =>
        paneMockState.titles.filter((t) => t.editor === tab.editor).at(-1)!;
      act(() => pane().handleTitleEditStart());
      act(() => pane().setTitleDraft("新しい名前"));
      await act(() => pane().handleTitleSave());
      await waitFor(() => expect(h.rows.get(d.a)!.name).toBe("新しい名前"));
      await sleep(100);
      // 打っている名前は置き換えない。打っていなければ新しい名前を入れる。
      expect(name().value).toBe(typing ? "打ちかけ" : "新しい名前");
      if (typing) return;
      fireEvent.focus(name());
      await act(async () => {
        fireEvent.blur(name());
      });
      await sleep(200);
      expect(h.rows.get(d.a)!.name).toBe("新しい名前");
      expect(h.toasts).toHaveLength(0);
    },
    30_000,
  );

  it("A1 外の要約は、編集中の詳細欄の保存後も残る", async () => {
    const d = seed(150);
    const detail = await openDetail(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    const tab = await openTab(d.a);
    // 詳細欄が打ち、その保存より先に中央が保存する。
    changeSummary(detail, "詳細欄の要約");
    await type(tab.editor, "中央の追記");
    await saveScene(d.a);
    expect(h.saves.some((s) => s.fields.includes("summary"))).toBe(false);
    // 詳細欄の要約の保存が試みられた後に判定する。
    await waitFor(
      () =>
        expect(h.saves.some((s) => s.fields.includes("summary"))).toBe(true),
      { timeout: 8_000 },
    );
    await sleep(100);
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    expect(dbBody(d.a)).toContain("中央の追記");
    expect(summaryField(detail).value).toBe("詳細欄の要約");
  }, 30_000);

  it("A2 外の要約は、未編集の詳細欄が後で要約を保存しても残る", async () => {
    const d = seed(150);
    const detail = await openDetail(d.a);
    h.rows.set(d.a, { ...h.rows.get(d.a)!, summary: "外の要約", version: 1 });
    const tab = await openTab(d.a);
    await type(tab.editor, "中央の追記");
    await saveScene(d.a);
    changeSummary(detail, "詳細欄の要約");
    await waitFor(
      () =>
        expect(h.saves.some((s) => s.fields.includes("summary"))).toBe(true),
      { timeout: 8_000 },
    );
    await sleep(100);
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    expect(summaryField(detail).value).toBe("詳細欄の要約");
  }, 30_000);

  it("A5 書込みと読み直しの間に入った外の要約は、次の保存で上書きされない", async () => {
    const d = seed(150);
    const detail = await openDetail(d.a);
    h.afterWrite = (id) => {
      const row = h.rows.get(id)!;
      h.rows.set(id, {
        ...row,
        summary: "外の要約",
        version: Number(row.version) + 1,
      });
    };
    changeSummary(detail, "一回目");
    await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe("外の要約"), {
      timeout: 8_000,
    });
    await sleep(100);
    const attempts = h.saves.length;
    changeSummary(detail, "二回目");
    await waitFor(() => expect(h.saves.length).toBeGreaterThan(attempts), {
      timeout: 8_000,
    });
    await sleep(100);
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    expect(summaryField(detail).value).toBe("二回目");
  }, 30_000);

  it("B1 本文と要約の保存を交互に2往復できる", async () => {
    const d = seed(150);
    const detail = await openDetail(d.a);
    const tab = await openTab(d.a);
    for (let i = 1; i <= 2; i += 1) {
      await type(tab.editor, `中央${i}`);
      await saveScene(d.a);
      changeSummary(detail, `要約${i}`);
      await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe(`要約${i}`), {
        timeout: 8_000,
      });
    }
    expect(h.saves.filter((s) => s.ok).length).toBeGreaterThanOrEqual(4);
    expect(h.toasts).toHaveLength(0);
  }, 30_000);

  it("B2 詳細欄の本文保存後、未編集の中央でも本文を保存できる", async () => {
    const d = seed(600_000);
    const detail = await openDetail(d.a);
    await type(bodyEditor(detail), "詳細欄の追記");
    await waitFor(() => expect(bodySaves().some((s) => s.ok)).toBe(true), {
      timeout: 8_000,
    });
    const tabView = mountTab(d.a);
    await waitTab(tabView.editor, "start.詳細欄の追記");
    const tab = { ...tabView, editor: tabView.editor()! };
    await type(tab.editor, "中央の追記");
    await saveScene(d.a);
    expect(dbBody(d.a)).toContain("中央の追記");
    expect(h.toasts).toHaveLength(0);
  }, 30_000);
});

describe("面の外の親の付け外し", () => {
  it("知らせた後は、詳細欄の要約も中央の本文も保存できる", async () => {
    const d = seed(150);
    const detail = await openDetail(d.a);
    const tab = await openTab(d.a);
    // 親の設定は、欄が持たない値だけを書いて版を 1 つ進める。
    const row = h.rows.get(d.a)!;
    const written = Number(row.version) + 1;
    row.version = written;
    act(() => announceOwnWrite("codex", d.a, written));
    await type(tab.editor, "後の本文");
    await saveScene(d.a);
    expect(dbBody(d.a)).toContain("後の本文");
    changeSummary(detail, "後の要約");
    await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe("後の要約"), {
      timeout: 8_000,
    });
    expect(h.toasts).toHaveLength(0);
  }, 30_000);
});

describe("競合の帯の「保持」: 項目の詳細欄の本文の欄", () => {
  const external = (id: string, patch: Row) => {
    const row = h.rows.get(id)!;
    h.rows.set(id, { ...row, ...patch, version: Number(row.version) + 1 });
  };
  const banners = () => useExternalWriteStore.getState().conflicts.length;
  const conflict = (id: string, key: DocumentKey) =>
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: id,
        domain: "codex",
        opType: "codex.update",
        entityId: id,
      });
    });
  async function keep(view: View) {
    await act(async () => {
      fireEvent.click(within(view.container).getByTestId("external-edit-keep"));
    });
    await waitFor(() => expect(banners()).toBe(0), { timeout: 8_000 });
  }
  const written = (field: string) =>
    h.saves.filter((save) => save.ok && save.fields.includes(field));

  it.each([false, true])(
    "要約の書込み内の読取りで帯が替わると保存しない（段階: %s）",
    async (phase) => {
      const d = seed();
      if (phase) seedPhase(d.a);
      const detail = await openDetail(d.a, phase ? "phase." : "start.");
      const key = phase
        ? ({ kind: "codex", id: d.a, phaseId: "phase-1" } as const)
        : d.key;
      const summary = phase
        ? detail.getByDisplayValue("s0")
        : summaryField(detail);
      fireEvent.change(summary, { target: { value: "手元" } });
      if (phase)
        Object.assign(h.phase!, { summaryOverride: "外部", version: 8 });
      else external(d.a, { summary: "外部" });
      conflict(d.a, key);
      const store = useExternalWriteStore.getState();
      const next = { ...store.conflicts[0]! };
      let entryReads = 0;
      h.onRead = (sql) => {
        if (
          phase
            ? !sql.startsWith('select "project_id" from "codex_entries"')
            : !sql.includes('from "codex_entries"') || ++entryReads !== 2
        )
          return;
        h.onRead = null;
        store.shiftConflict(key);
        store.pushConflict(next);
      };
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      await waitFor(() => expect(h.onRead).toBeNull());
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(next);
      expect(h.saves).toHaveLength(0);
      expect(h.phaseWrites).toHaveLength(0);
      expect(phase ? h.phase!.summaryOverride : h.rows.get(d.a)!.summary).toBe(
        "外部",
      );
      expect(summary).toHaveValue("手元");
    },
  );

  it("打った要約だけを書き、打っていない本文とメモの外の値を残す", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    changeSummary(detail, "手元の要約");
    external(d.a, { content: pmDoc("外の本文"), notes: pmDoc("外のメモ") });
    await conflict(d.a, d.key);
    await keep(detail);
    await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe("手元の要約"), {
      timeout: 8_000,
    });
    await sleep(2_500);
    expect(dbBody(d.a)).toBe("外の本文");
    expect(plainText(h.rows.get(d.a)!.notes as string)).toBe("外のメモ");
    expect(written("content")).toHaveLength(0);
    expect(written("notes")).toHaveLength(0);
  }, 30_000);

  it("打った本文を書き、後で打った要約は帯を出して外の値を残し、もう一度の保持で書く", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    await type(bodyEditor(detail), "手元の追記");
    external(d.a, { summary: "外の要約" });
    await conflict(d.a, d.key);
    await keep(detail);
    await waitFor(() => expect(dbBody(d.a)).toContain("手元の追記"), {
      timeout: 8_000,
    });
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    changeSummary(detail, "後の要約");
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    expect(h.rows.get(d.a)!.summary).toBe("外の要約");
    await keep(detail);
    await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe("後の要約"), {
      timeout: 8_000,
    });
  }, 30_000);

  it("空の本文の項目は、打たずに保持を 2 回しても外の本文を残す", async () => {
    const d = seed();
    h.rows.get(d.a)!.content = "{}";
    const detail = await openDetail(d.a, "");
    external(d.a, { content: pmDoc("外の本文") });
    for (let round = 0; round < 2; round += 1) {
      await conflict(d.a, d.key);
      await keep(detail);
      await sleep(2_500);
    }
    expect(dbBody(d.a)).toBe("外の本文");
    expect(h.saves.filter((save) => save.ok)).toHaveLength(0);
  }, 30_000);

  it("中央が本文を持つ時も、打った要約だけを書く", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    await openTab(d.a);
    await waitDetail(detail, "start.", false);
    changeSummary(detail, "手元の要約");
    external(d.a, { notes: pmDoc("外のメモ") });
    await conflict(d.a, d.key);
    await keep(detail);
    await waitFor(() => expect(h.rows.get(d.a)!.summary).toBe("手元の要約"), {
      timeout: 8_000,
    });
    await sleep(2_500);
    expect(plainText(h.rows.get(d.a)!.notes as string)).toBe("外のメモ");
    expect(written("notes")).toHaveLength(0);
  }, 30_000);

  function addAlias(view: View, value: string) {
    fireEvent.click(view.getByTestId("aliases-add-button"));
    const input = view.getByTestId("aliases-input");
    act(() => input.focus());
    fireEvent.change(input, { target: { value } });
    return act(async () => input.blur());
  }

  it("触っていない構造の欄は、保持の後の保存で外の値を残す", async () => {
    const d = seed();
    const detail = await openDetail(d.a);
    external(d.a, {
      aliases: JSON.stringify(["外の別名"]),
      excludedAliases: JSON.stringify(["外の除外"]),
      contextMode: "hidden",
    });
    await conflict(d.a, d.key);
    await keep(detail);
    await addAlias(detail, "手元の別名");
    await waitFor(
      () => expect(h.rows.get(d.a)!.aliases).toContain("手元の別名"),
      { timeout: 8_000 },
    );
    const row = h.rows.get(d.a)!;
    expect(row.aliases).toContain("外の別名");
    expect(row.excludedAliases).toContain("外の除外");
    expect(row.contextMode).toBe("hidden");
  }, 30_000);

  it("保存できなかった読みは、保持で表記ごとに合わせる", async () => {
    const d = seed();
    const language = useSettingsStore.getState().projectLanguage;
    useSettingsStore.setState({ projectLanguage: "ja" });
    onTestFinished(() => {
      useSettingsStore.setState({ projectLanguage: language });
    });
    Object.assign(h.rows.get(d.a)!, {
      aliases: JSON.stringify(["通称"]),
      readings: JSON.stringify({ 通称: ["もと"] }),
    });
    const detail = await openDetail(d.a);
    external(d.a, { readings: JSON.stringify({ 通称: ["そと"] }) });
    const input = detail.getByTestId("codex-hero-reading-input");
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "てもと" } });
    await act(async () => input.blur());
    await waitFor(() => expect(h.saves.some((save) => !save.ok)).toBe(true), {
      timeout: 8_000,
    });
    if (banners() === 0) await conflict(d.a, d.key);
    await keep(detail);
    await waitFor(() => expect(h.rows.get(d.a)!.readings).toContain("てもと"), {
      timeout: 8_000,
    });
    expect(JSON.parse(h.rows.get(d.a)!.readings as string)).toEqual({
      [d.a]: ["てもと"],
      通称: ["そと"],
    });
  }, 30_000);

  it("外で改名された項目は、保持の後に別名を足しても新しい名前の読みが残る", async () => {
    const d = seed();
    const language = useSettingsStore.getState().projectLanguage;
    useSettingsStore.setState({ projectLanguage: "ja" });
    onTestFinished(() => {
      useSettingsStore.setState({ projectLanguage: language });
    });
    const detail = await openDetail(d.a);
    // 一覧は古いまま（外の書込みの読み直しより先に「保持」を押す）。
    external(d.a, {
      name: "新名",
      readings: JSON.stringify({ 新名: ["しんめい"] }),
    });
    await conflict(d.a, d.key);
    await keep(detail);
    await addAlias(detail, "通称");
    await waitFor(() => expect(h.rows.get(d.a)!.aliases).toContain("通称"), {
      timeout: 8_000,
    });
    expect(h.rows.get(d.a)!.readings).toContain("しんめい");
  }, 30_000);

  it("段階は、打っていない欄を読み直した値にし、後の打ち足しで外の値を消さない", async () => {
    const d = seed();
    seedPhase(d.a);
    const detail = await openDetail(d.a, "phase.");
    const key: DocumentKey = { kind: "codex", id: d.a, phaseId: "phase-1" };
    // 段階の要約欄には目印が無いので、表示の値で取る。
    const summary = detail.getByDisplayValue("s0") as HTMLTextAreaElement;
    await type(bodyEditor(detail), "手元");
    h.phase = {
      ...h.phase!,
      summaryOverride: "外の要約",
      contextModeOverride: "hidden",
      version: Number(h.phase!.version) + 1,
    };
    await conflict(d.a, key);
    await keep(detail);
    await waitFor(
      () => expect(String(h.phase!.contentOverride)).toContain("手元"),
      { timeout: 8_000 },
    );
    expect(h.phase!.summaryOverride).toBe("外の要約");
    await sleep(200);
    // 作者は表示されている文に打ち足す。
    act(() => {
      fireEvent.change(summary, {
        target: { value: `${summary.value}の追記` },
      });
    });
    await waitFor(
      () => expect(h.phase!.summaryOverride).toBe("外の要約の追記"),
      { timeout: 8_000 },
    );
    // 模擬は 2 欄しか反映しないので、送った欄の名前で確かめる。
    expect(h.phaseWrites.flat()).toContain("summaryOverride");
    expect(h.phaseWrites.flat()).not.toContain("contextModeOverride");
  }, 30_000);

  it("段階は、保持の読込中に別の段階へ移っても、前の段階の値を表示しない", async () => {
    const d = seed();
    seedPhase(d.a);
    h.phaseB = {
      ...h.phase!,
      id: "phase-2",
      anchorNodeId: "scene-2",
      summaryOverride: "b0",
      contentOverride: pmDoc("phase-b."),
    };
    usePhaseStore.setState({
      phasesByEntry: {
        [d.a]: [h.phase, h.phaseB] as unknown as CodexEntryPhase[],
      },
      sceneTimeIndex: buildSceneTimeIndex(
        ["scene-1", "scene-2"].map(
          (id, index) =>
            ({
              id,
              projectId: PROJECT_ID,
              parentId: null,
              nodeType: "scene",
              sortOrder: `a${index}`,
              storyTimeOrder: null,
            }) as never,
        ),
      ),
    });
    const detail = await openDetail(d.a, "phase.");
    const key: DocumentKey = { kind: "codex", id: d.a, phaseId: "phase-1" };
    await conflict(d.a, key);
    let release!: () => void;
    h.phaseReadGate = new Promise<void>((resolve) => (release = resolve));
    await act(async () => {
      fireEvent.click(
        within(detail.container).getByTestId("external-edit-keep"),
      );
    });
    await act(async () => {
      useTreeStore.setState({ activeSceneId: "scene-2" });
    });
    await waitFor(() => expect(detail.getByDisplayValue("b0")).toBeDefined(), {
      timeout: 8_000,
    });
    h.phaseReadGate = null;
    await act(async () => release());
    await waitFor(() => expect(banners()).toBe(0), { timeout: 8_000 });
    await sleep(200);
    expect(detail.queryByDisplayValue("s0")).toBeNull();
    expect(detail.getByDisplayValue("b0")).toBeDefined();
  }, 30_000);

  it("中央の段階の本文も、打っていなければ保持で外の本文を上書きしない", async () => {
    const d = seed(150);
    seedPhase(d.a);
    const tab = await openTab(d.a, "phase.");
    const key: DocumentKey = { kind: "codex", id: d.a, phaseId: "phase-1" };
    h.phase = {
      ...h.phase!,
      contentOverride: pmDoc("外の段階。"),
      version: Number(h.phase!.version) + 1,
    };
    await conflict(d.a, key);
    await act(() => keepMineInStandaloneEditor(key));
    act(() => useExternalWriteStore.setState({ conflicts: [] }));
    await sleep(1_000);
    expect(plainText(String(h.phase!.contentOverride))).toBe("外の段階。");
    await type(tab.editor, "追記");
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    expect(plainText(String(h.phase!.contentOverride))).toBe("外の段階。");
  }, 30_000);

  it("一覧に無い項目も、外で改名された後の別名の保存で新しい名前の読みを残す", async () => {
    const d = seed();
    const language = useSettingsStore.getState().projectLanguage;
    useSettingsStore.setState({ projectLanguage: "ja" });
    onTestFinished(() => {
      useSettingsStore.setState({ projectLanguage: language });
    });
    const detail = await openDetail(d.a);
    // 検索の絞り込みで一覧から外れ、詳細欄は選択中の行を使う。
    act(() => {
      useCodexStore.setState((state) => ({
        entries: state.entries.filter((row) => row.id !== d.a),
      }));
    });
    external(d.a, {
      name: "新名",
      readings: JSON.stringify({ 新名: ["しんめい"] }),
    });
    await conflict(d.a, d.key);
    await keep(detail);
    await addAlias(detail, "通称");
    await waitFor(() => expect(h.rows.get(d.a)!.aliases).toContain("通称"), {
      timeout: 8_000,
    });
    expect(h.rows.get(d.a)!.readings).toContain("しんめい");
  }, 30_000);

  it("中央の段階の本文を保持で書いた後の取り消しは、直前の外の本文へ戻す", async () => {
    const d = seed(150);
    seedPhase(d.a);
    const tab = await openTab(d.a, "phase.");
    const key: DocumentKey = { kind: "codex", id: d.a, phaseId: "phase-1" };
    // 店の控えは古いまま、保存先だけが変わる。
    h.phase = {
      ...h.phase!,
      contentOverride: pmDoc("外の段階。"),
      version: Number(h.phase!.version) + 1,
    };
    await type(tab.editor, "手元");
    await sleep(600);
    if (banners() === 0) await conflict(d.a, key);
    await act(() => keepMineInStandaloneEditor(key));
    act(() => useExternalWriteStore.setState({ conflicts: [] }));
    await waitFor(
      () => expect(String(h.phase!.contentOverride)).toContain("手元"),
      { timeout: 8_000 },
    );
    await act(async () => {
      await useGlobalHistoryStore.getState().undo();
    });
    await waitFor(
      () =>
        expect(plainText(String(h.phase!.contentOverride))).toBe("外の段階。"),
      { timeout: 8_000 },
    );
  }, 30_000);

  // 詳細欄の保存が版の競合で拒まれて出る帯（知らせの無い外の書込み）。
  const outsidePhaseBody = () => {
    h.phase = {
      ...h.phase!,
      contentOverride: pmDoc("外の段階。"),
      version: Number(h.phase!.version) + 1,
    };
  };
  const phaseBody = () => plainText(String(h.phase!.contentOverride));
  async function openCentralAndDetail(centralDelay: number) {
    const d = seed(centralDelay);
    seedPhase(d.a);
    const tab = await openTab(d.a, "phase.");
    const detail = await openDetail(d.a, "phase.", false);
    const summary = detail.getByDisplayValue("s0") as HTMLTextAreaElement;
    const changePhaseSummary = () =>
      act(() => {
        fireEvent.change(summary, { target: { value: "手元の要約" } });
      });
    return { tab, detail, changePhaseSummary };
  }

  it("段階は、中央の本文に触れていなければ、要約の帯の保持で外の本文を上書きしない", async () => {
    const { tab, detail, changePhaseSummary } = await openCentralAndDetail(150);
    outsidePhaseBody();
    changePhaseSummary();
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    await keep(detail);
    await waitFor(() => expect(h.phase!.summaryOverride).toBe("手元の要約"), {
      timeout: 8_000,
    });
    await sleep(1_000);
    expect(phaseBody()).toBe("外の段階。");
    // 中央は古い表示のままなので、打った後の保存は帯になる。
    await type(tab.editor, "追記");
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    expect(phaseBody()).toBe("外の段階。");
  }, 30_000);

  it("段階は、要約の帯の保持で中央の未保存の本文を書いた後、取り消しで外の本文へ戻せる", async () => {
    const { tab, detail, changePhaseSummary } =
      await openCentralAndDetail(4_000);
    await type(tab.editor, "中央の追記");
    outsidePhaseBody();
    changePhaseSummary();
    await waitFor(() => expect(banners()).toBe(1), { timeout: 3_000 });
    await keep(detail);
    await waitFor(() => expect(phaseBody()).toContain("中央の追記"), {
      timeout: 8_000,
    });
    await act(async () => {
      await useGlobalHistoryStore.getState().undo();
    });
    await waitFor(() => expect(phaseBody()).toBe("外の段階。"), {
      timeout: 8_000,
    });
  }, 30_000);

  it("段階の本文の保存が版の競合で拒まれたら帯を出し、保持で書く", async () => {
    const d = seed();
    seedPhase(d.a);
    const detail = await openDetail(d.a, "phase.");
    outsidePhaseBody();
    await type(bodyEditor(detail), "手元");
    await waitFor(() => expect(banners()).toBe(1), { timeout: 8_000 });
    expect(phaseBody()).toBe("外の段階。");
    await keep(detail);
    await waitFor(() => expect(phaseBody()).toBe("phase.手元"), {
      timeout: 8_000,
    });
  }, 30_000);
});
