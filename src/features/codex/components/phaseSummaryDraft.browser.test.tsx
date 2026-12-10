import { act, cleanup, render, waitFor } from "@testing-library/react";
import clipboardUserEvent from "@testing-library/user-event";
import { getTableColumns } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  isSummaryDocument,
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { codexEntryPhases } from "@/db/schema";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18n from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { DetailsTab } from "./DetailsTab";

const stamp = "2026-01-01T00:00:00Z";
const entry: CodexEntry = {
  id: "phase-summary-entry",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "項目",
  summary: "",
  content: "{}",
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
const sceneId = "scene-1";
const phase: CodexEntryPhase = {
  id: "phase-summary-phase",
  entryId: entry.id,
  anchorNodeId: sceneId,
  label: "段階",
  summaryOverride: "短文",
  contentOverride: null,
  contextModeOverride: null,
  version: 1,
  createdAt: stamp,
  updatedAt: stamp,
};
const inherited = {
  ...phase,
  id: "phase-inherited",
  anchorNodeId: "scene-2",
  summaryOverride: null,
};
const sceneTimeIndex = buildSceneTimeIndex(
  [sceneId, inherited.anchorNodeId].map((id, index) => ({
    id,
    projectId: entry.projectId,
    parentId: null,
    nodeType: "scene",
    title: "場面",
    synopsis: null,
    intent: null,
    sortOrder: `a${index}`,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: stamp,
    updatedAt: stamp,
  })),
);
const attrs = {
  source: "ai",
  timestamp: stamp,
  chatMessageId: "msg-1",
  traceId: "trace-1",
};
const marked = (model: string) =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "短文",
            marks: [{ type: "authorship", attrs: { ...attrs, model } }],
          },
        ],
      },
    ],
  });
const treeState = useTreeStore.getState();
const codexState = useCodexStore.getState();
const phaseState = usePhaseStore.getState();
const attributionState = useAttributionStore.getState();
const richField = () =>
  page.getByRole("textbox", { name: i18n.t("codex.detail.summaryLabel") });
const decoratedText = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll(".attribution-ai"),
    (el) => el.textContent,
  );
const field = () =>
  page.getByPlaceholder(i18n.t("codex.detail.phaseSummaryPlaceholder"));
const banner = () => page.getByTestId("external-edit-conflict");
const open = () =>
  render(
    <DetailsTab
      entry={entry}
      summary=""
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />,
  );

function stubBridge(initial: CodexEntryPhase) {
  const rows = new Map([
    [initial.id, initial],
    [inherited.id, inherited],
  ]);
  type Patch = {
    phaseId: string;
    baseVersion: number;
    summaryOverride: string;
  };
  const write = vi.fn((patch: Patch) => {
    const row = rows.get(patch.phaseId);
    if (!row || patch.baseVersion !== row.version) {
      return { ok: false, error: "version conflict" };
    }
    const { summaryOverride: raw } = patch;
    const version = row.version + 1;
    rows.set(row.id, {
      ...row,
      version,
      summaryOverride:
        raw === "" || isSummaryDocument(raw) ? raw : summaryDocFromPlain(raw),
    });
    return { ok: true, value: { version } };
  });
  // DB と Native は合成行のスタブ。Drizzle、Phase API、版検査、詳細欄は実物。
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: Patch & { operation: string };
      },
    ) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        const params = args?.params ?? [];
        if (sql.includes('from "codex_entry_phases"')) {
          const records = [...rows.values()]
            .filter((row) => params[0] === row.id || params[0] === row.entryId)
            .map((row) =>
              Object.fromEntries(
                Object.entries(getTableColumns(codexEntryPhases)).map(
                  ([key, column]) => [
                    column.name,
                    row[key as keyof CodexEntryPhase],
                  ],
                ),
              ),
            );
          return { ok: true, value: { rows: records } };
        }
        if (
          sql.startsWith('select "project_id" from "codex_entries"') &&
          params[0] === entry.id
        ) {
          return {
            ok: true,
            value: { rows: [{ project_id: entry.projectId }] },
          };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (
        cmd === "codex_mutate" &&
        args?.payload?.operation === "phase.update"
      ) {
        const { phaseId, baseVersion, summaryOverride } = args.payload;
        return write({ phaseId, baseVersion, summaryOverride });
      }
      return { ok: true, value: null };
    },
  });
  return {
    write,
    externalUpdate: (summaryOverride: string) => {
      rows.set(initial.id, { ...initial, version: 2, summaryOverride });
    },
    row: (id = initial.id) => rows.get(id)!,
  };
}

async function loadScene() {
  publishCurrentProjectId(entry.projectId);
  setCurrentWorkspaceIdentity({
    path: "/synthetic-phase-summary.gdx",
    openRevision: 1,
  });
  useTreeStore.setState({ activeSceneId: sceneId });
  usePhaseStore.setState({ sceneTimeIndex, resolutionMode: "reading" });
  useAttributionStore.setState({ showAttribution: true, filterSource: null });
  await load();
}
const load = () => usePhaseStore.getState().loadPhasesForEntry(entry.id);
const showScene = (id: string) =>
  act(() => useTreeStore.setState({ activeSceneId: id }));
const insertInMiddle = async () => {
  await richField().click();
  await act(() => userEvent.keyboard("{Home}{ArrowRight}x"));
  await expect.element(richField()).toHaveTextContent("短x文");
};

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  for (const id of [phase.id, inherited.id]) {
    discardDetachedDrafts(`codex-phase:${entry.id}:${id}:summary`);
  }
  useAttributionStore.setState(attributionState);
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  usePhaseStore.setState(phaseState);
  useTreeStore.setState(treeState);
  useCodexStore.setState(codexState);
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
});

it("実 Chromium の詳細欄で既存の色と属性を保ち、版付き IPC に文書を送る", async () => {
  const db = stubBridge({ ...phase, summaryOverride: marked("old") });
  await loadScene();
  const view = open();
  await expect.poll(() => decoratedText(view.container)).toEqual(["短文"]);
  expect(
    getComputedStyle(view.container.querySelector(".attribution-ai")!)
      .backgroundColor,
  ).not.toBe("rgba(0, 0, 0, 0)");
  expect(db.write).not.toHaveBeenCalled();

  await insertInMiddle();
  expect(decoratedText(view.container)).toEqual(["短", "文"]);
  const previousEditor = richField().element();
  await showScene(inherited.anchorNodeId);
  await showScene(sceneId);
  await expect.element(richField()).toHaveTextContent("短x文");
  expect(richField().element()).not.toBe(previousEditor);
  expect(decoratedText(view.container)).toEqual(["短", "文"]);

  await expect.poll(() => db.row().version).toBe(2);
  expect(db.write).toHaveBeenCalledExactlyOnceWith({
    phaseId: phase.id,
    baseVersion: 1,
    summaryOverride: db.row().summaryOverride,
  });
  const mark = {
    type: "authorship",
    attrs: expect.objectContaining({ ...attrs, model: "old" }),
  };
  expect(JSON.parse(db.row().summaryOverride!).content[0].content).toEqual([
    { type: "text", text: "短", marks: [mark] },
    { type: "text", text: "x" },
    { type: "text", text: "文", marks: [mark] },
  ]);

  view.unmount();
  await load();
  const reopen = open();
  await expect.element(richField()).toHaveTextContent("短x文");
  expect(decoratedText(reopen.container)).toEqual(["短", "文"]);
  await showScene(inherited.anchorNodeId);
  await expect.element(field()).toHaveValue("短x文");
  expect(db.write).toHaveBeenCalledOnce();
  expect(db.row(inherited.id).summaryOverride).toBeNull();
  await act(() => field().fill("継承を編集"));
  await expect.poll(() => db.row(inherited.id).version).toBe(2);
  expect(db.write).toHaveBeenNthCalledWith(2, {
    phaseId: inherited.id,
    baseVersion: 1,
    summaryOverride: "継承を編集",
  });

  await showScene(sceneId);
  await expect.element(richField()).toHaveTextContent("短x文");
  await act(() => richField().fill(""));
  await expect.poll(() => db.row().version).toBe(3);
  expect(db.write).toHaveBeenNthCalledWith(3, {
    phaseId: phase.id,
    baseVersion: 2,
    summaryOverride: "",
  });
  await act(() => richField().fill("  "));
  await expect.poll(() => db.row().version).toBe(4);
  expect(summaryPlain(db.write.mock.calls[3]![0].summaryOverride)).toBe("  ");
});

it("詳細欄に貼った平文の空行を、両隣の出典と一緒に保存する", async () => {
  const db = stubBridge({ ...phase, summaryOverride: marked("old") });
  await loadScene();
  const view = open();
  await expect.poll(() => decoratedText(view.container)).toEqual(["短文"]);
  expect(db.write).not.toHaveBeenCalled();

  await richField().click();
  await act(() => userEvent.keyboard("{Home}{ArrowRight}"));
  await act(() => clipboardUserEvent.paste("X\n\nY"));

  await expect.poll(() => db.row().version, { timeout: 5000 }).toBe(2);
  const raw = db.row().summaryOverride!;
  expect(db.write).toHaveBeenCalledExactlyOnceWith({
    phaseId: phase.id,
    baseVersion: 1,
    summaryOverride: raw,
  });
  expect(summaryPlain(raw)).toBe("短X\n\nY文");
  const mark = {
    type: "authorship",
    attrs: expect.objectContaining({ ...attrs, model: "old" }),
  };
  const paragraphs = JSON.parse(raw).content;
  expect(paragraphs).toHaveLength(3);
  expect(paragraphs[0].content).toEqual([
    { type: "text", text: "短", marks: [mark] },
    { type: "text", text: "X" },
  ]);
  expect(paragraphs[1]).toEqual({ type: "paragraph" });
  expect(paragraphs[2].content).toEqual([
    { type: "text", text: "Y" },
    { type: "text", text: "文", marks: [mark] },
  ]);

  view.unmount();
  await load();
  const reopen = open();
  await expect
    .poll(() =>
      Array.from(
        richField().element().querySelectorAll("p"),
        (p) => p.textContent,
      ),
    )
    .toEqual(["短X", "", "Y文"]);
  expect(decoratedText(reopen.container)).toEqual(["短", "文"]);
  expect(db.write).toHaveBeenCalledOnce();
});

it.each([
  {
    label: "出典だけの更新",
    before: marked("old"),
    after: marked("new"),
    conflict: true,
  },
  {
    label: "無印の保存形式差",
    before: "短文",
    after: summaryDocFromPlain("短文"),
    conflict: false,
  },
])(
  "旧版で拒まれた下書きを開き直す: $label",
  async ({ before, after, conflict }) => {
    const db = stubBridge({ ...phase, summaryOverride: before });
    await loadScene();

    const first = open();
    await expect.element(richField()).toHaveTextContent("短文");
    db.externalUpdate(after);
    await insertInMiddle();
    await waitFor(
      () => expect(first.getByTestId("external-edit-conflict")).toBeVisible(),
      { timeout: 5000 },
    );
    expect(db.write).toHaveBeenCalledExactlyOnceWith({
      phaseId: phase.id,
      baseVersion: 1,
      summaryOverride: expect.any(String),
    });
    const sent = db.write.mock.calls[0]![0].summaryOverride;
    expect(isSummaryDocument(sent)).toBe(true);
    expect(db.row().summaryOverride).toBe(after);

    first.unmount();
    await load();
    expect(
      usePhaseStore
        .getState()
        .phasesByEntry[entry.id]?.find((r) => r.id === phase.id)?.version,
    ).toBe(2);
    const reopen = open();
    await act(async () => {});
    await expect.element(richField()).toHaveTextContent("短x文");
    if (conflict) {
      expect.soft(db.write).toHaveBeenCalledOnce();
      await expect.element(banner(), { timeout: 5000 }).toBeVisible();
      expect(db.row()).toMatchObject({ version: 2, summaryOverride: after });
      expect(decoratedText(reopen.container)).toEqual(["短", "文"]);
      expect(
        richField()
          .element()
          .querySelector("[data-authorship]")
          ?.getAttribute("model"),
      ).toBe("old");
      await act(() => page.getByTestId("external-edit-reload").click());
      await expect.element(richField()).toHaveTextContent(/^短文$/);
      expect(decoratedText(reopen.container)).toEqual(["短文"]);
    } else {
      await expect.poll(() => db.row().version).toBe(3);
      expect(db.write.mock.calls.slice(1)).toEqual([
        [{ phaseId: phase.id, baseVersion: 2, summaryOverride: sent }],
      ]);
      await expect.element(banner()).not.toBeInTheDocument();
      await expect.element(richField()).toHaveTextContent("短x文");
    }
    reopen.unmount();
    if (conflict) expect(db.write).toHaveBeenCalledOnce();
  },
);
