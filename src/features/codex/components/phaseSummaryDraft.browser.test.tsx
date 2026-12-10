import { act, cleanup, render, waitFor } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { codexEntryPhases } from "@/db/schema";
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
const sceneTimeIndex = buildSceneTimeIndex([
  {
    id: sceneId,
    projectId: entry.projectId,
    parentId: null,
    nodeType: "scene",
    title: "場面",
    synopsis: null,
    intent: null,
    sortOrder: "a0",
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: stamp,
    updatedAt: stamp,
  },
]);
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
            marks: [{ type: "authorship", attrs: { source: "ai", model } }],
          },
        ],
      },
    ],
  });
const treeState = useTreeStore.getState();
const codexState = useCodexStore.getState();
const phaseState = usePhaseStore.getState();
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
  let row = initial;
  type Patch = {
    phaseId: string;
    baseVersion: number;
    summaryOverride: string;
  };
  const write = vi.fn((patch: Patch) => {
    if (patch.phaseId !== row.id || patch.baseVersion !== row.version) {
      return { ok: false, error: "version conflict" };
    }
    row = {
      ...row,
      version: row.version + 1,
      summaryOverride: summaryDocFromPlain(patch.summaryOverride),
    };
    return { ok: true, value: { version: row.version } };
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
        if (
          sql.includes('from "codex_entry_phases"') &&
          (params[0] === row.id || params[0] === row.entryId)
        ) {
          const record = Object.fromEntries(
            Object.entries(getTableColumns(codexEntryPhases)).map(
              ([key, column]) => [
                column.name,
                row[key as keyof CodexEntryPhase],
              ],
            ),
          );
          return { ok: true, value: { rows: [record] } };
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
      row = { ...row, version: 2, summaryOverride };
    },
    row: () => row,
  };
}

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  discardDetachedDrafts(`codex-phase:${entry.id}:${phase.id}:summary`);
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  usePhaseStore.setState(phaseState);
  useTreeStore.setState(treeState);
  useCodexStore.setState(codexState);
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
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
    publishCurrentProjectId(entry.projectId);
    setCurrentWorkspaceIdentity({
      path: "/synthetic-phase-summary.gdx",
      openRevision: 1,
    });
    useTreeStore.setState({ activeSceneId: sceneId });
    usePhaseStore.setState({ sceneTimeIndex, resolutionMode: "reading" });
    const load = () => usePhaseStore.getState().loadPhasesForEntry(entry.id);
    await load();

    const first = open();
    await expect.element(field()).toHaveValue("短文");
    db.externalUpdate(after);
    await act(() => field().fill("下書き"));
    await waitFor(
      () => expect(first.getByTestId("external-edit-conflict")).toBeVisible(),
      { timeout: 5000 },
    );
    expect(db.write).toHaveBeenCalledExactlyOnceWith({
      phaseId: phase.id,
      baseVersion: 1,
      summaryOverride: "下書き",
    });
    expect(db.row().summaryOverride).toBe(after);

    first.unmount();
    await load();
    expect(usePhaseStore.getState().phasesByEntry[entry.id]?.[0]?.version).toBe(
      2,
    );
    const reopen = open();
    await act(async () => {});
    await expect.element(field()).toHaveValue("下書き");
    if (conflict) {
      expect.soft(db.write).toHaveBeenCalledOnce();
      await expect.element(banner(), { timeout: 5000 }).toBeVisible();
      expect(db.row()).toMatchObject({ version: 2, summaryOverride: after });
      await expect.element(field()).toHaveValue("下書き");
    } else {
      await expect
        .poll(
          () => usePhaseStore.getState().phasesByEntry[entry.id]?.[0]?.version,
        )
        .toBe(3);
      expect(db.write.mock.calls.slice(1)).toEqual([
        [{ phaseId: phase.id, baseVersion: 2, summaryOverride: "下書き" }],
      ]);
      await expect.element(banner()).not.toBeInTheDocument();
      await expect.element(field()).toHaveValue("下書き");
    }
    reopen.unmount();
    if (conflict) expect(db.write).toHaveBeenCalledOnce();
  },
);
