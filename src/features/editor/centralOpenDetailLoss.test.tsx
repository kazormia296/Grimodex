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
} from "@testing-library/react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  discardDocumentInGroup,
  saveScene,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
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
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";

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
  /** 次の保存を、版の照合の前（DB に届く前）で待たせる。 */
  holdArrival: null as null | Promise<void>,
  /** 本文を運ぶ保存を失敗させる。 */
  failBody: false,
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
          return {
            ok: true,
            value: { rows: [columnsOf(codexEntryPhases, h.phase)] },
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
        const arrival = h.holdArrival;
        h.holdArrival = null;
        if (arrival) await arrival;
        const { contentOverride, baseVersion } = args.payload;
        const version = Number(h.phase.version);
        if (Number(baseVersion) !== version) {
          return { ok: false, error: "PHASE_VERSION_CONFLICT" };
        }
        h.phase = {
          ...h.phase,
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
        const fields = ["name", "summary", "content", "notes"].filter(
          (k) => payload[k] !== undefined,
        );
        const failed = h.failBody && payload.content !== undefined;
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
  h.toasts.length = 0;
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

function CodexHost({ id }: { id: string }) {
  const entry = useCodexStore((s) => s.entries.find((e) => e.id === id));
  return entry ? (
    <CodexDetailContent key={entry.id} entry={entry} onDelete={() => {}} />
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

const tabElement = (id: string) => (
  <EditorPane
    nodeId={id}
    contentType="codex"
    groupIndex={0}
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
  const field = view.container.querySelector(
    '[data-testid="codex-detail-summary"]',
  ) as HTMLTextAreaElement;
  expect(field.readOnly).toBe(false);
  act(() => {
    fireEvent.change(field, { target: { value } });
  });
}

const bodySaves = () => h.saves.filter((s) => s.fields.includes("content"));

afterEach(async () => {
  for (const open of opens.splice(0)) open();
  h.failBody = false;
  h.holdArrival = null;
  await new Promise((resolve) => setTimeout(resolve, 80));
  discardAllAutoSaves();
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 40));
  _resetDocumentSaveCoordinatorForTests();
  _resetRetainedEditorRecoveryDraftsForTests();
  useExternalWriteStore.setState({ conflicts: [] });
  useRenamePropagationStore.getState().close();
  h.phase = null;
  useTreeStore.setState({ activeSceneId: undefined });
  usePhaseStore.setState({ phasesByEntry: {} });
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
        expect(h.rows.get(d.a)!.summary).toBe(withSummary ? "meta" : "");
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

    it("詳細欄の保存が失敗したら、中央は読み込まず、詳細欄の文と未保存を保つ（最初の mount）", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      await type(bodyEditor(detail), "[D]");
      h.failBody = true;
      const tab = mountTab(d.a);
      await waitFor(() => expect(bodySaves()).toHaveLength(1), {
        timeout: 8_000,
      });
      await sleep(400);
      expect(tab.editor()?.state.doc.textContent ?? "").toBe("");
      expect(tab.editor()?.isEditable ?? false).toBe(false);
      await waitDetail(detail, "start.[D]", true);
      expect(noticeIn(detail)).toBeNull();
      expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(
        true,
      );
      expect(dbBody(d.a)).toBe("start.");
      // 開き直すと、もう一度保存してから読む。
      h.failBody = false;
      tab.view.unmount();
      await openTab(d.a, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
    });

    it("詳細欄の保存が失敗したら、中央は読み込まず、詳細欄の文と未保存を保つ（前のタブあり）", async () => {
      const d = seed();
      const tab = await openTab(d.b, "other.");
      const detail = await openDetail(d.a);
      await type(bodyEditor(detail), "[D]");
      h.failBody = true;
      act(() => {
        tab.view.rerender(tabElement(d.a));
      });
      await waitFor(() => expect(bodySaves()).toHaveLength(1), {
        timeout: 8_000,
      });
      await sleep(400);
      expect(tab.editor.state.doc.textContent).not.toContain("start.");
      expect(tab.editor.isEditable).toBe(false);
      await waitDetail(detail, "start.[D]", true);
      expect(noticeIn(detail)).toBeNull();
      expect(useEditorSessionStore.getState().isDocumentDirty(d.key)).toBe(
        true,
      );
      // 前の項目へ戻れる。その後に開き直すと、保存してから読む。
      h.failBody = false;
      act(() => {
        tab.view.rerender(tabElement(d.b));
      });
      await waitTab(() => tab.editor, "other.");
      act(() => {
        tab.view.rerender(tabElement(d.a));
      });
      await waitTab(() => tab.editor, "start.[D]");
      expect(dbBody(d.a)).toBe("start.[D]");
      expect(dbBody(d.b)).toBe("other.");
    });

    it("詳細欄の帯の「自分の版を残す」は、タブの中央の本文を保存する", async () => {
      const d = seed();
      const detail = await openDetail(d.a);
      const tab = await openTab(d.a);
      await type(tab.editor, "[T]");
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
      // 中央は版を取り直して保存を予約する（この試験の自動保存は発火しないので流す）。
      // 届いていなければ、古い版の保存は拒まれる。
      await act(async () => {
        await saveScene(d.a);
      });
      expect(dbBody(d.a)).toBe("start.[T]");
    });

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
  },
);
