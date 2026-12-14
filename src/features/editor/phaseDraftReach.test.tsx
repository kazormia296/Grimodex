// @vitest-environment happy-dom
/** 10a-2 比較用。順の成立だけを assert し、版で異なる保存結果は R44 行に出す。 */
import { paneMockState as pane } from "./editorPaneMocks.testSupport";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  summaryDocFromPlain as doc,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { codexEntries, codexEntryPhases } from "@/db/schema";
import type { CodexEntry } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { CodexDetailContent } from "@/features/codex/components/CodexDetailContent";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { EditorPane } from "./EditorPane";
import { useEditorSessionStore } from "./editorSessionStore";
import { useSceneContentStore } from "./sceneContentStore";

// 本物の schedule の戻り値を記録する。拒否をモックで作らない。
const reservations = vi.hoisted(() => [] as [number, boolean][]);
vi.mock("@/hooks/useAutoSave", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useAutoSave")>();
  const { useCallback } = await import("react");
  const useAutoSave: typeof actual.useAutoSave = (...args) => {
    const save = actual.useAutoSave(...args);
    const { schedule } = save;
    const delay = args[1] ?? 2000;
    return {
      ...save,
      schedule: useCallback(() => {
        const accepted = schedule();
        reservations.push([delay, accepted]);
        return accepted;
      }, [delay, schedule]),
    };
  };
  return { ...actual, useAutoSave };
});

const fields = ["summary", "content"] as const;
type Field = (typeof fields)[number];
type View = ReturnType<typeof render>;
const delay = { summary: 1000, content: 2000 };
const stamp = "2026-01-01T00:00:00.000Z";
const entry: CodexEntry = {
  id: "entry",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "項目",
  summary: "base",
  content: doc("base"),
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 1,
  createdAt: stamp,
  updatedAt: stamp,
};
const phase = (id: string): CodexEntryPhase => ({
  id,
  entryId: entry.id,
  anchorNodeId: `scene-${id}`,
  label: id,
  summaryOverride: `${id}0`,
  contentOverride: doc(`${id}0`),
  contextModeOverride: null,
  version: 1,
  createdAt: stamp,
  updatedAt: stamp,
});
const key = (phaseId: string) =>
  ({ kind: "codex", id: entry.id, phaseId }) as const;
const external = () => useExternalWriteStore.getState();
const db = new Map<string, CodexEntryPhase>();
const writes: string[] = [];
const tick = (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));

// 一覧だけを保留する。単行の再照合は通す。
const gates: (() => void)[] = [];
let holdList: (() => Promise<void>) | undefined;
function hold() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.push(release);
  const started = vi.fn(() => wait);
  holdList = started;
  return {
    started,
    async open() {
      if (holdList === started) holdList = undefined;
      await act(async () => release());
      await tick();
    },
  };
}

function columns(
  table: typeof codexEntries | typeof codexEntryPhases,
  row: Record<string, unknown>,
) {
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([name, column]) => [
      column.name,
      row[name] ?? null,
    ]),
  );
}
function installBridge() {
  const rows = (rows: unknown[]) => ({ ok: true, value: { rows } });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: {
          operation: string;
          phaseId: string;
          baseVersion: number;
        } & Partial<
          Pick<CodexEntryPhase, "summaryOverride" | "contentOverride">
        >;
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        if (sql.startsWith('select "project_id" from "codex_entries"')) {
          return rows([{ project_id: entry.projectId }]);
        }
        if (sql.includes('from "codex_entry_phases"')) {
          const list = args?.params?.includes(entry.id);
          if (list && holdList) await holdList();
          return rows(
            [...db.values()]
              .filter((p) => list || args?.params?.includes(p.id))
              .map((p) => columns(codexEntryPhases, p)),
          );
        }
        return rows(
          sql.includes('from "codex_entries"')
            ? [columns(codexEntries, entry)]
            : [],
        );
      }
      if (
        cmd === "codex_mutate" &&
        args?.payload?.operation === "phase.update"
      ) {
        const { phaseId, baseVersion, summaryOverride, contentOverride } =
          args.payload;
        const row = db.get(phaseId)!;
        const ok = row.version === baseVersion;
        writes.push(
          `${phaseId}@${baseVersion}:${summaryOverride ?? contentOverride}${ok ? "" : "拒否"}`,
        );
        if (!ok) return { ok: false, error: "phase version conflict" };
        const version = row.version + 1;
        db.set(phaseId, {
          ...row,
          version,
          ...(summaryOverride !== undefined ? { summaryOverride } : {}),
          ...(contentOverride !== undefined ? { contentOverride } : {}),
        });
        return { ok: true, value: { version } };
      }
      return { ok: true, value: null };
    },
  });
}

beforeEach(async () => {
  pane.Ribbon = (
    await vi.importActual<typeof import("./EditorPaneRibbon")>(
      "./EditorPaneRibbon",
    )
  ).EditorPaneRibbon;
  vi.useFakeTimers();
  pane.editors.length = writes.length = reservations.length = 0;
  installBridge();
  publishCurrentProjectId(entry.projectId);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useProjectStore.setState({ currentProjectId: entry.projectId });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  external().clear();
  useCodexStore.setState({ entries: [entry], selectedEntry: entry });
  usePhaseStore.getState().resetForProject();
  for (const id of ["A", "B"]) db.set(id, phase(id));
  useTreeStore.setState({ activeSceneId: "scene-A" });
  const phases = [...db.values()];
  usePhaseStore.setState({
    phasesByEntry: { [entry.id]: phases },
    sceneTimeIndex: buildSceneTimeIndex(
      phases.map((p, i) => ({
        id: p.anchorNodeId!,
        projectId: entry.projectId,
        parentId: null,
        nodeType: "scene",
        title: p.label,
        sortOrder: `a${i}`,
        storyTimeOrder: null,
        storyTimeLabel: null,
        status: null,
        synopsis: null,
        intent: null,
        povCharacterId: null,
        locationId: null,
        charCount: 0,
        createdAt: stamp,
        updatedAt: stamp,
      })),
    ),
    resolutionMode: "reading",
  });
});

afterEach(async () => {
  holdList = undefined;
  for (const release of gates.splice(0)) release();
  discardAllAutoSaves();
  await act(async () => cleanup());
  await tick(100);
  for (const id of db.keys()) {
    for (const field of fields)
      discardDetachedDrafts(`codex-phase:${entry.id}:${id}:${field}`);
  }
  _resetDocumentSaveCoordinatorForTests();
  pane.Ribbon = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function detail() {
  const view = render(<CodexDetailContent entry={entry} onDelete={() => {}} />);
  await tick();
  return view;
}
const box = (view: View) =>
  view.container.querySelector<HTMLTextAreaElement>(
    `textarea[placeholder="${i18next.t("codex.detail.phaseSummaryPlaceholder")}"]`,
  )!;
const body = (view: View) =>
  view.container.querySelector<HTMLElement & { editor: Editor }>(
    '[data-testid="codex-content-editor"] .ProseMirror',
  )!.editor;
const shown = (view: View, field: Field) =>
  field === "summary" ? box(view).value : body(view).getText();
function edit(view: View, field: Field, text: string, accepted = true) {
  reservations.length = 0;
  act(() => {
    if (field === "summary")
      fireEvent.change(box(view), { target: { value: text } });
    else body(view).commands.setContent(JSON.parse(doc(text)));
  });
  expect(shown(view, field)).toBe(text);
  expect(reservations).toEqual([[delay[field], accepted]]);
}
function outside(shared = false) {
  db.set("A", {
    ...phase("A"),
    version: 2,
    summaryOverride: "外S",
    contentOverride: doc("外C"),
  });
  if (shared)
    act(() =>
      external().pushConflict({
        documentKey: key("A"),
        sceneId: entry.id,
        domain: "codex",
        opType: "phase.update",
        entityId: "A",
      }),
    );
}
const button = (view: View, which: "keep" | "reload") =>
  view.container.querySelector<HTMLButtonElement>(
    `[data-testid="external-edit-${which}"]`,
  );
async function click(view: View, which: "keep" | "reload") {
  const target = button(view, which);
  expect(target?.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(target!);
  });
  await tick();
}
async function flush() {
  let result = "ok";
  await act(async () => {
    try {
      await flushAllAutoSaves();
    } catch (error) {
      result = String(error);
    }
  });
  await tick();
  return result;
}
function observe(view: View | null, id: string, stage: string) {
  const row = db.get(id)!;
  const data = {
    stage,
    id,
    version: row.version,
    db: [row.summaryOverride, summaryPlain(row.contentOverride!)],
    ui: view && fields.map((field) => shown(view, field)),
    dirty: useEditorSessionStore.getState().isDocumentDirty(key(id)),
    banner: view && !!button(view, "keep"),
    keys: external().conflicts.map((c) => c.documentKey),
    writes: writes.splice(0),
  };
  console.log("R44", JSON.stringify(data));
}
async function reopen(view: View, id: string) {
  view.unmount();
  await tick(3000);
  observe(null, id, "閉じた後");
  const again = await detail();
  observe(again, id, "再表示");
  await tick(3000);
  observe(again, id, `再表示後flush:${await flush()}`);
  return again;
}

it("対照：両欄とも単独のタイマーで模擬DBの値・版が進む", async () => {
  const view = await detail();
  edit(view, "summary", "概要");
  await tick(1500);
  expect(db.get("A")).toMatchObject({ summaryOverride: "概要", version: 2 });
  edit(view, "content", "本文");
  await tick(2500);
  expect(db.get("A")!.contentOverride).toContain("本文");
  expect(db.get("A")!.version).toBe(3);
});

describe.each(fields)("Bの%s", (field) => {
  it.each([
    "予約拒否・別欄",
    "予約拒否・同欄",
    "同じ巡回・再読込",
    "同じ巡回・再読込後に直接閉じる",
    "同じ巡回・未解決",
  ])("順1 %s", async (path) => {
    const view = await detail();
    const rejected = path.startsWith("予約拒否");
    const first =
      path === "予約拒否・別欄"
        ? field === "summary"
          ? "content"
          : "summary"
        : field;
    edit(view, first, "手元A");
    outside();
    if (rejected) await tick(3000);
    expect(!!button(view, "reload")).toBe(rejected);
    act(() => useTreeStore.getState().setActiveScene("scene-B"));
    await tick();
    expect(shown(view, field)).toBe("B0");
    const lease = rejected ? acquireQuiescenceLease("window-close") : undefined;
    try {
      edit(view, field, "手元B", !rejected);
    } finally {
      lease?.release();
    }
    await tick(3000);
    expect(external().conflicts[0]?.documentKey).toMatchObject({
      ...key("A"),
      draftOnly: true,
    });
    expect(db.get("B")).toEqual(phase("B"));
    observe(view, "B", "A競合");
    if (path !== "同じ巡回・未解決") {
      await click(view, "reload");
      expect(external().conflicts).toEqual([]);
      expect(usePhaseStore.getState().phasesByEntry[entry.id][0].version).toBe(
        2,
      );
    }
    await tick(3000);
    observe(view, "B", "タイマー");
    if (path !== "同じ巡回・再読込後に直接閉じる") {
      observe(view, "B", `flush:${await flush()}`);
    }
    await reopen(view, "B");
  });
});

it.each([
  ["閉じる", "再読込から"],
  ["閉じない", "再読込から"],
  ["閉じる", "保持から"],
  ["閉じない", "保持から"],
])("順2 詳細を%s・%s解放", async (path, order) => {
  const center = render(
    <EditorPane
      nodeId={entry.id}
      contentType="codex"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  await tick(200);
  const editor = pane.editors[0] as Editor;
  expect(editor.getText()).toBe("A0");
  const view = await detail();
  expect(body(view).isEditable).toBe(false);
  act(() => {
    editor.commands.setContent(JSON.parse(doc("中央C")));
  });
  expect(editor.getText()).toBe("中央C");
  edit(view, "summary", "手元S");
  outside(true);
  const keep = hold();
  await click(view, "keep");
  expect(keep.started).toHaveBeenCalledOnce();
  expect(button(view, "keep")?.disabled).toBe(true);
  const reload = hold();
  await click(center, "reload");
  expect(reload.started).toHaveBeenCalledTimes(2);
  expect(editor.getText()).toBe("中央C");
  expect(db.get("A")!.summaryOverride).toBe("外S");
  if (path === "閉じる") view.unmount();
  // 中央・詳細の再読込と、先に押した保持の一覧を別々に返す。
  if (order === "保持から") await keep.open();
  await reload.open();
  expect(editor.getText()).toBe("外C");
  expect(button(center, "reload")).toBeNull();
  if (order === "再読込から") await keep.open();
  const mounted = path === "閉じる" ? null : view;
  observe(mounted, "A", "解放直後");
  await tick(3000);
  observe(mounted, "A", "解放3秒後");
  const current = mounted ?? (await detail());
  observe(current, "A", `中央:${editor.getText()}`);
  observe(current, "A", `flush:${await flush()}`);
  await reopen(current, "A");
});

it.each([
  ["summary", "A0"],
  ["content", "A0"],
  ["summary", ""],
  ["content", ""],
] as const)(
  "順3 未入力の%s（初期表示「%s」）で入力・保持とも予約拒否",
  async (field, initial) => {
    // 「空」は未予約の欄。表示自体も空のときと区別する。
    if (!initial) {
      const row = {
        ...phase("A"),
        summaryOverride: "",
        contentOverride: doc(""),
      };
      db.set("A", row);
      usePhaseStore.setState({
        phasesByEntry: { [entry.id]: [...db.values()] },
      });
    }
    const view = await detail();
    edit(view, field === "summary" ? "content" : "summary", "先行");
    outside(true);
    const reload = hold();
    await click(view, "reload");
    expect(reload.started).toHaveBeenCalledOnce();
    expect(shown(view, field)).toBe(initial);
    const lease = acquireQuiescenceLease("window-close");
    try {
      edit(view, field, "追記", false);
      await reload.open();
      expect(external().conflicts).toContainEqual(
        expect.objectContaining({
          documentKey: { ...key("A"), draftOnly: true },
        }),
      );
      observe(view, "A", "追記後");
      reservations.length = 0;
      await click(view, "keep");
      expect(reservations).toEqual([
        [delay.summary, false],
        [delay.content, false],
      ]);
      observe(view, "A", "保持後");
    } finally {
      lease.release();
    }
    const again = await reopen(view, "A");
    if (button(again, "keep")) {
      await click(again, "keep");
      observe(again, "A", `再保持後flush:${await flush()}`);
    }
  },
);
