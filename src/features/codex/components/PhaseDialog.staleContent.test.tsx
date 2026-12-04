// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { codexEntryPhases } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { TimelineTab } from "./TimelineTab";

const projectId = "phase-dialog-project";
const phase: CodexEntryPhase = {
  id: "phase-dialog-1",
  entryId: "entry-1",
  anchorNodeId: "scene-1",
  label: "Phase",
  summaryOverride: null,
  contentOverride:
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old body"}]}]}',
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

let persistedPhase: CodexEntryPhase;

function installDatabaseBoundary() {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args?: { sql?: string; payload?: Record<string, unknown> },
    ) => {
      if (command === "db_execute") {
        const sql = args?.sql ?? "";
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: projectId }] } };
        }
        if (/from "codex_entry_phases"/.test(sql)) {
          const row: Record<string, unknown> = {};
          for (const [key, column] of Object.entries(
            getTableColumns(codexEntryPhases),
          )) {
            row[column.name] =
              persistedPhase[key as keyof CodexEntryPhase] ?? null;
          }
          return { ok: true, value: { rows: [row] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (command === "codex_mutate") {
        const payload = args?.payload ?? {};
        if (payload.operation === "phase.update") {
          if (payload.baseVersion !== persistedPhase.version) {
            return { ok: false, error: "version conflict" };
          }
          persistedPhase = {
            ...persistedPhase,
            ...(typeof payload.label === "string"
              ? { label: payload.label }
              : {}),
            ...(typeof payload.summaryOverride === "string" ||
            payload.summaryOverride === null
              ? { summaryOverride: payload.summaryOverride }
              : {}),
            ...(typeof payload.contentOverride === "string" ||
            payload.contentOverride === null
              ? { contentOverride: payload.contentOverride }
              : {}),
            version: persistedPhase.version + 1,
          };
        }
        return { ok: true, value: null };
      }
      return { ok: true, value: null };
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// 実物の store と DB の境界を通す（年表タブの鉛筆から開く）。
describe("PhaseDialog stale content", () => {
  it("本文の遅延保存が先に完了したあと、要約だけを編集して保存しても増えた本文を残す", async () => {
    persistedPhase = { ...phase };
    installDatabaseBoundary();
    publishCurrentProjectId(projectId);
    setCurrentWorkspaceIdentity({ path: "/phase-dialog.gdx", openRevision: 1 });
    usePhaseStore.getState().resetForProject();
    usePhaseStore.setState({
      phasesByEntry: { [phase.entryId]: [phase] },
      sceneTimeIndex: buildSceneTimeIndex([
        {
          id: "scene-1",
          projectId,
          parentId: null,
          nodeType: "scene",
          sortOrder: "a0",
        } as never,
      ]),
    });
    useTreeStore.setState({
      nodes: [{ id: "scene-1", nodeType: "scene", title: "Scene" } as never],
    });

    render(
      <TimelineTab
        entry={
          {
            id: phase.entryId,
            projectId,
            type: "character",
            name: "N",
            content: "{}",
          } as never
        }
      />,
    );
    await waitFor(() => expect(screen.getByText(phase.label)).toBeTruthy());
    fireEvent.click(
      screen
        .getAllByRole("button")
        .find((button) => button.querySelector(".lucide-pencil"))!,
    );

    // ダイアログを開いている間に、先に打った本文の保存が着く。
    const appendedBody =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old body + typed text"}]}]}';
    await act(async () => {
      await usePhaseStore
        .getState()
        .updatePhase(
          phase.id,
          { contentOverride: appendedBody },
          { baseVersion: phase.version },
        );
    });

    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.change(screen.getByPlaceholderText("このフェーズ以降の概要..."), {
      target: { value: "summary only" },
    });
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));

    await waitFor(() =>
      expect(persistedPhase.summaryOverride).toBe("summary only"),
    );
    expect(persistedPhase.contentOverride).toBe(appendedBody);
  });
});
