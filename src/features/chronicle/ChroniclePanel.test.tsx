// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import type { EventRow } from "./api";
import { EventDateFields } from "./EventDateFields";
import type { ChronicleLayout } from "./chronicleLayout";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";

// ── ./api を丸ごとモック（DB に触らせない）。読み取りのみ。 ──
const apiMocks = vi.hoisted(() => ({
  listEvents: vi.fn(),
  listSceneEvents: vi.fn(),
  listEventRelations: vi.fn(),
  listEventParticipantsForProject: vi.fn(),
}));
vi.mock("./api", () => apiMocks);

// ── 手動 CRUD は tracked-write（ui* ラッパ）経由になったのでこちらをモック ──
const eventMocks = vi.hoisted(() => ({
  uiCreateEvent: vi.fn(),
  uiUpdateEvent: vi.fn(),
  uiDeleteEvent: vi.fn(),
  uiAddEventRelation: vi.fn(),
  uiRemoveEventRelation: vi.fn(),
  uiSetEventParticipants: vi.fn(),
  uiLinkSceneEvent: vi.fn(),
  uiUnlinkSceneEvent: vi.fn(),
}));
vi.mock("@/features/agent-writes/event", () => eventMocks);

const bulkMocks = vi.hoisted(() => ({
  uiMutateChronicleBulk: vi.fn(),
}));
vi.mock("@/features/agent-writes/chronicleBulk", () => bulkMocks);

// ── toast（sonner）をモックしてエラー通知の発火だけ検証 ──
const toastMocks = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMocks }));
const inspectorMocks = vi.hoisted(() => ({
  draftRejected: vi.fn(),
  detailRejected: vi.fn(),
  resolveBaseVersion: vi.fn<() => Promise<number>>(),
}));

// ── SR announcer をモック（読み込み完了/ズーム通知の発火を検証） ──
const announceMocks = vi.hoisted(() => ({ announce: vi.fn() }));
vi.mock("@/lib/a11y/announcer", () => announceMocks);

// ── tabStore.openPinned（シーンを開く）をモック ──
const tabMocks = vi.hoisted(() => ({ openPinned: vi.fn() }));
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: { getState: () => tabMocks },
}));

// ── 暦/季節フックは DB と本文ロードに依存するのでスタブ化 ──
const seasonMocks = vi.hoisted(() => ({
  useSeasonConflicts: vi.fn(),
  retryConflicts: vi.fn(),
}));
vi.mock("./useSeasonConflicts", () => ({
  useSeasonConflicts: seasonMocks.useSeasonConflicts,
}));

// ── 重い子コンポーネントは観測しやすいテストダブルへ差し替える ──
vi.mock("./ChronicleViewport", () => ({
  ChronicleViewport: ({
    isActive,
    isInteractive,
    layout,
    eventsById,
    hasCalendarAxis,
    onMoveEvent,
    onDeleteEvent,
    onCreateAt,
    onSelectEvent,
    onViewChange,
    onNudgeSelected,
    onResizeSelectedBy,
    onAssignGroup,
  }: {
    isActive?: boolean;
    isInteractive?: boolean;
    layout: ChronicleLayout;
    eventsById: Map<string, unknown>;
    hasCalendarAxis?: boolean;
    onMoveEvent?: (
      id: string,
      newStartDay: number | null,
      newCodexId: string | null | undefined,
    ) => void;
    onDeleteEvent?: (id: string) => void;
    onCreateAt?: (day: number | null, codexId: string | null) => void;
    onSelectEvent?: (
      id: string,
      mods?: { toggle: boolean; range: boolean },
    ) => void;
    onViewChange?: (v: { pxPerDay: number; viewStartDay: number }) => void;
    onNudgeSelected?: (deltaDays: number) => void;
    onResizeSelectedBy?: (edge: "start" | "end", deltaDays: number) => void;
    onAssignGroup?: (groupId: string | null, codexId: string) => void;
  }) => (
    <div
      data-testid="viewport"
      data-n={eventsById.size}
      data-is-active={isActive}
      data-is-interactive={isInteractive}
      data-has-calendar-axis={hasCalendarAxis}
      data-ea-is-interval={layout.markerById.get("ea")?.isInterval}
      data-ids={[...eventsById.keys()].join(",")}
    >
      <button
        data-testid="move-event-btn"
        onClick={() => onMoveEvent?.("ea", 200, undefined)}
      >
        move-event
      </button>
      <button
        data-testid="move-undated-event-btn"
        onClick={() => onMoveEvent?.("undated", 220, undefined)}
      >
        move-undated-event
      </button>
      <button
        data-testid="move-undated-lane-btn"
        onClick={() => onMoveEvent?.("undated", null, "c2")}
      >
        move-undated-lane
      </button>
      <button
        data-testid="move-subday-event-btn"
        onClick={() => onMoveEvent?.("ea", 200.5, undefined)}
      >
        move-subday-event
      </button>
      <button
        data-testid="move-scene-btn"
        onClick={() => onMoveEvent?.("scene:sc1", 200, undefined)}
      >
        move
      </button>
      <button
        data-testid="ctx-delete-scene-btn"
        onClick={() => onDeleteEvent?.("scene:sc1")}
      >
        ctx-delete
      </button>
      <button
        data-testid="create-subday-btn"
        onClick={() => onCreateAt?.(200.5, null)}
      >
        create-subday
      </button>
      <button
        data-testid="select-scene-btn"
        onClick={() => onSelectEvent?.("scene:sc1")}
      >
        select-scene
      </button>
      <button
        data-testid="select-range-anchor-btn"
        onClick={() => onSelectEvent?.("ea")}
      >
        select-range-anchor
      </button>
      <button
        data-testid="select-undated-btn"
        onClick={() => onSelectEvent?.("undated")}
      >
        select-undated
      </button>
      <button
        data-testid="shift-select-scene-btn"
        onClick={() =>
          onSelectEvent?.("scene:sc1", { toggle: false, range: true })
        }
      >
        shift-select-scene
      </button>
      <button
        data-testid="zoom-btn"
        onClick={() => onViewChange?.({ pxPerDay: 9, viewStartDay: 0 })}
      >
        zoom
      </button>
      <button
        data-testid="pan-btn"
        onClick={() => onViewChange?.({ pxPerDay: 9, viewStartDay: 555 })}
      >
        pan
      </button>
      <button
        data-testid="resize-end-btn"
        onClick={() => onResizeSelectedBy?.("end", 5)}
      >
        resize-end
      </button>
      <button
        data-testid="rapid-nudge-btn"
        onClick={() => {
          onNudgeSelected?.(1);
          onNudgeSelected?.(1);
        }}
      >
        rapid-nudge
      </button>
      <button
        data-testid="assign-group-btn"
        onClick={() => onAssignGroup?.("group-1", "c1")}
      >
        assign-group
      </button>
    </div>
  ),
}));
vi.mock("./ChronicleToolbar", () => ({
  ChronicleToolbar: ({
    onNew,
    disabled,
    creating,
    onShowRemovedApprovals,
  }: {
    onNew: () => void;
    disabled?: boolean;
    creating?: boolean;
    onShowRemovedApprovals: () => void;
  }) => (
    <>
      <button
        data-testid="toolbar-new"
        disabled={disabled || creating}
        onClick={onNew}
      >
        new
      </button>
      <button
        data-testid="toolbar-removed-approvals"
        onClick={onShowRemovedApprovals}
      >
        removed
      </button>
    </>
  ),
}));
vi.mock("./ChronicleReapproveAllDialog", () => ({
  ChronicleReapproveAllDialog: ({
    open,
    projectId,
  }: {
    open: boolean;
    projectId: string | null;
  }) => (open ? <div data-testid="reapprove-all-open">{projectId}</div> : null),
}));
vi.mock("./ChronicleInspector", () => ({
  ChronicleInspector: ({
    event,
    isScene,
    onPatch,
    onDelete,
    onLinkScene,
    onUnlinkScene,
    onOpenScene,
    onPull,
    onPatchDraft,
    onPatchDetail,
    onChangeParticipants,
    authorRevealScenes,
  }: {
    event: EventRow;
    isScene?: boolean;
    authorRevealScenes?: { id: string; title: string }[];
    onPatch: (patch: Partial<EventRow>) => void;
    onPatchDraft?: (
      patch: Partial<EventRow>,
      options?: { preexistingDraft?: boolean },
    ) => void | Promise<void>;
    onPatchDetail?: (
      detail: string,
      baseVersion: number,
      options?: {
        preexistingDraft?: boolean;
        resolveBaseVersion?: () => Promise<number>;
      },
    ) => Promise<{ version: number }>;
    onChangeParticipants?: (
      change: { add: string } | { remove: string },
    ) => void;
    onDelete: () => void;
    onLinkScene?: (sceneId: string, mode: "event" | "scene") => void;
    onUnlinkScene?: (sceneId: string) => void;
    onOpenScene?: () => void;
    onPull?: () => void;
  }) => (
    <div>
      <span data-testid="insp-title">{event.title}</span>
      <span data-testid="insp-author">
        {event.authorRevealSceneId ?? "none"}
      </span>
      <span data-testid="insp-author-scenes">
        {(authorRevealScenes ?? []).map((scene) => scene.id).join(",")}
      </span>
      <span data-testid="insp-detail">{event.detail}</span>
      <span data-testid="insp-version">{event.version}</span>
      <span data-testid="insp-precision">{event.precision}</span>
      <EventDateFields
        {...event}
        isEvent={!isScene}
        calendar={{ daysPerYear: 360, seasonBoundaries: [] }}
        onPatch={onPatch}
      />
      <span data-testid="insp-is-scene">{isScene ? "yes" : "no"}</span>
      <span data-testid="insp-can-open">{onOpenScene ? "yes" : "no"}</span>
      <button data-testid="open-scene-btn" onClick={() => onOpenScene?.()}>
        open-scene
      </button>
      <button
        data-testid="patch-btn"
        onClick={() => onPatch({ title: "新題" })}
      >
        patch
      </button>
      <button
        data-testid="author-s1-btn"
        onClick={() => onPatch({ authorRevealSceneId: "s1" })}
      >
        author-s1
      </button>
      <button
        data-testid="author-s2-btn"
        onClick={() => onPatch({ authorRevealSceneId: "s2" })}
      >
        author-s2
      </button>
      <button
        data-testid="reveal-scene-patch-btn"
        onClick={() => onPatch({ revealSceneId: "s1" })}
      >
        reveal-scene
      </button>
      <button
        data-testid="draft-patch-btn"
        onClick={() => {
          void Promise.resolve(onPatchDraft?.({ title: "下書き題" })).catch(
            inspectorMocks.draftRejected,
          );
        }}
      >
        draft-patch
      </button>
      <button
        data-testid="preexisting-draft-patch-btn"
        onClick={() => {
          void Promise.resolve(
            onPatchDraft?.(
              { title: "quiescing draft" },
              { preexistingDraft: true },
            ),
          ).catch(inspectorMocks.draftRejected);
        }}
      >
        preexisting draft patch
      </button>
      <button
        data-testid="parallel-patch-btn"
        onClick={() => {
          void Promise.resolve(onPatchDraft?.({ title: "並行題" })).catch(
            inspectorMocks.draftRejected,
          );
          void Promise.resolve(
            onPatchDetail?.("並行詳細", event.version),
          ).catch(inspectorMocks.detailRejected);
        }}
      >
        parallel-patch
      </button>
      <button
        data-testid="resolved-detail-btn"
        onClick={() => {
          void Promise.resolve(
            onPatchDetail?.("確認詳細", event.version, {
              resolveBaseVersion: inspectorMocks.resolveBaseVersion,
            }),
          ).catch(inspectorMocks.detailRejected);
        }}
      >
        resolved-detail
      </button>
      <button
        data-testid="participants-btn"
        onClick={() => onChangeParticipants?.({ add: "c1" })}
      >
        participants
      </button>
      <button
        data-testid="participants-add-c2-btn"
        onClick={() => onChangeParticipants?.({ add: "c2" })}
      >
        add c2
      </button>
      <button
        data-testid="participants-remove-a-btn"
        onClick={() => onChangeParticipants?.({ remove: "a" })}
      >
        remove a
      </button>
      <button
        data-testid="participants-remove-c1-btn"
        onClick={() => onChangeParticipants?.({ remove: "c1" })}
      >
        remove c1
      </button>
      <button data-testid="delete-btn" onClick={() => onDelete()}>
        delete
      </button>
      <button
        data-testid="link-btn"
        onClick={() => onLinkScene?.("s1", "scene")}
      >
        link
      </button>
      <button
        data-testid="link-event-btn"
        onClick={() => onLinkScene?.("s1", "event")}
      >
        link-event
      </button>
      <button data-testid="unlink-btn" onClick={() => onUnlinkScene?.("s1")}>
        unlink
      </button>
      <button data-testid="pull-btn" onClick={() => onPull?.()}>
        pull
      </button>
    </div>
  ),
}));
vi.mock("./ChronicleCalendarEditor", () => ({
  ChronicleCalendarEditor: () => null,
}));
vi.mock("./ChronicleExtractDialog", () => ({
  ChronicleExtractDialog: () => null,
}));

import { ChroniclePanel } from "./ChroniclePanel";
import { AlreadyNotifiedSaveError } from "@/hooks/useAutoSave";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useChronicleStore } from "./chronicleStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useTimelineStore } from "@/features/timeline/timelineStore";

const NOW = "2026-06-27T00:00:00.000Z";

function makeEvent(over: Partial<EventRow> = {}): EventRow {
  return {
    id: "ea",
    projectId: "p1",
    title: "原題",
    note: null,
    detail: null,
    ordinal: "a0",
    primaryCodexId: null,
    locationCodexId: null,
    startTime: null,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "none",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    secret: false,
    revealSceneId: null,
    laneGroup: null,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({
    activeWorkspaceId: "workspace-a-id",
    activeWorkspacePath: "/workspace-a",
    workspaceOpenRevision: 1,
    workspaceSwitchInProgress: false,
    workspaceHydrated: true,
  });
  useProjectStore.setState({ currentProjectId: null });
  useChronicleStore.setState({
    selectedEventId: null,
    selectedEventIds: [],
    pxPerDay: null,
    viewStartDay: null,
    axisMode: null,
    viewProjectId: null,
    viewWorkspaceId: null,
    viewWorkspacePath: null,
  });
  useCodexStore.setState({ entries: [] });
  useTimelineStore.setState({ selectedNodeIds: [] });
  // scene-event 書き戻し先のツリーストア action は DB を叩くので mock に差し替える。
  useTreeStore.setState({
    nodes: [],
    loadTree: vi.fn().mockResolvedValue(undefined),
    updateNodeTitle: vi.fn().mockResolvedValue(undefined),
    updateSynopsis: vi.fn().mockResolvedValue(undefined),
    updatePovCharacter: vi.fn().mockResolvedValue(undefined),
    updateLocation: vi.fn().mockResolvedValue(undefined),
    updateChronicleDate: vi.fn().mockResolvedValue(undefined),
  });
  apiMocks.listSceneEvents.mockResolvedValue([]);
  apiMocks.listEventRelations.mockResolvedValue([]);
  apiMocks.listEventParticipantsForProject.mockResolvedValue([]);
  eventMocks.uiCreateEvent.mockResolvedValue({ id: "new", title: "" });
  eventMocks.uiUpdateEvent.mockResolvedValue({ version: 1 });
  eventMocks.uiDeleteEvent.mockResolvedValue({ version: 1 });
  eventMocks.uiSetEventParticipants.mockResolvedValue({ version: 1 });
  eventMocks.uiAddEventRelation.mockResolvedValue(undefined);
  eventMocks.uiRemoveEventRelation.mockResolvedValue(undefined);
  eventMocks.uiLinkSceneEvent.mockResolvedValue(undefined);
  eventMocks.uiUnlinkSceneEvent.mockResolvedValue(undefined);
  bulkMocks.uiMutateChronicleBulk.mockImplementation(
    async (
      operations: Array<{
        kind: string;
        eventId?: string;
        sceneId?: string;
        baseVersion?: number;
      }>,
    ) => ({
      eventResults: operations.flatMap((operation) =>
        operation.eventId
          ? [
              {
                kind: operation.kind,
                eventId: operation.eventId,
                version:
                  operation.kind === "eventDelete"
                    ? null
                    : (operation.baseVersion ?? 0) + 1,
              },
            ]
          : [],
      ),
      sceneResults: operations.flatMap((operation) =>
        operation.sceneId
          ? [
              {
                kind: operation.kind,
                sceneId: operation.sceneId,
                updatedAt: "2026-06-27T00:00:01.000Z",
              },
            ]
          : [],
      ),
      changeEventUid: "change-1",
      undoJournalId: "undo-1",
    }),
  );
  seasonMocks.useSeasonConflicts.mockReturnValue({
    hasCalendar: false,
    calendar: null,
    conflicts: [],
    conflictIds: new Set<string>(),
    ageConflicts: [],
    ageConflictIds: new Set<string>(),
    saveCalendar: vi.fn(),
    ensureDefaultCalendar: vi.fn(),
    conflictStatus: "ready",
    conflictLoadError: null,
    retryConflicts: seasonMocks.retryConflicts,
  });
});

describe("ChroniclePanel keepalive activity", () => {
  it("opens the removed-approvals list for the current project and closes it on a switch", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent()]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    fireEvent.click(await screen.findByTestId("toolbar-removed-approvals"));
    expect((await screen.findByTestId("reapprove-all-open")).textContent).toBe(
      "p1",
    );

    act(() => useProjectStore.setState({ currentProjectId: "p2" }));
    await waitFor(() =>
      expect(screen.queryByTestId("reapprove-all-open")).toBeNull(),
    );
  });

  it("通常表示の塗りをトップレベルの一面へ集約する", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent()]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    expect(await screen.findByTestId("chronicle-panel")).toHaveClass("bg-card");
  });

  it("inactive keepalive はqueryを開始せずviewportをmaterializeしない", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent()]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel isActive={false} />);

    expect(screen.queryByTestId("viewport")).toBeNull();
    expect(screen.getByTestId("chronicle-loading")).toBeTruthy();
    expect(apiMocks.listEvents).not.toHaveBeenCalled();
    expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        scope: {
          workspacePath: "/workspace-a",
          openRevision: 1,
          projectId: "p1",
        },
      }),
    );
  });

  it("Workspace切替中は旧scopeのqueryを開始せず、hydrate完了後だけ新scopeを読む", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent()]);
    useProjectStore.setState({ currentProjectId: "p1" });
    useWorkspaceStore.setState({
      workspaceSwitchInProgress: true,
      workspaceHydrated: false,
    });
    render(<ChroniclePanel />);

    expect(screen.queryByTestId("viewport")).toBeNull();
    expect(screen.getByTestId("chronicle-loading")).toBeTruthy();
    expect(apiMocks.listEvents).not.toHaveBeenCalled();
    expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        scope: null,
      }),
    );

    act(() => {
      useWorkspaceStore.setState({
        activeWorkspaceId: "workspace-b-id",
        activeWorkspacePath: "/workspace-b",
        workspaceOpenRevision: 2,
        workspaceSwitchInProgress: false,
        workspaceHydrated: true,
      });
    });

    await waitFor(() => {
      expect(apiMocks.listEvents).toHaveBeenCalledTimes(1);
      expect(apiMocks.listEvents).toHaveBeenCalledWith("p1");
      expect(screen.getByTestId("viewport")).toBeTruthy();
    });
    expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        scope: {
          workspacePath: "/workspace-b",
          openRevision: 2,
          projectId: "p1",
        },
      }),
    );
  });

  it("inactive中のTree更新は重いscene投影へ反映せず、再表示時にまとめて追従する", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    const view = render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    view.rerender(<ChroniclePanel isActive={false} />);
    seasonMocks.useSeasonConflicts.mockClear();
    act(() => {
      useTreeStore.setState({
        nodes: [makeScene({ id: "sc1" }), makeScene({ id: "sc2" })],
      });
    });
    expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        ageExtraEvents: [
          expect.objectContaining({
            id: "scene:sc1",
          }),
        ],
      }),
    );

    view.rerender(<ChroniclePanel isActive />);
    await waitFor(() => {
      expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
        expect.objectContaining({
          enabled: true,
          ageExtraEvents: [
            expect.objectContaining({ id: "scene:sc1" }),
            expect.objectContaining({ id: "scene:sc2" }),
          ],
        }),
      );
    });
  });

  it("query snapshot の読込中は viewport 操作を停止し、到着後に再開する", async () => {
    let resolveEvents: (rows: EventRow[]) => void = () => {};
    const pendingEvents = new Promise<EventRow[]>((resolve) => {
      resolveEvents = resolve;
    });
    apiMocks.listEvents.mockReturnValue(pendingEvents);
    useTreeStore.setState({ nodes: [makeScene()] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    expect(screen.queryByTestId("viewport")).toBeNull();
    expect(screen.getByTestId("chronicle-loading")).toBeTruthy();

    await act(async () => {
      resolveEvents([]);
      await pendingEvents;
    });
    await waitFor(() => {
      expect(screen.getByTestId("viewport")).toHaveAttribute(
        "data-is-active",
        "true",
      );
      expect(screen.getByTestId("viewport")).toHaveAttribute(
        "data-is-interactive",
        "true",
      );
    });
  });

  it("same-scope refresh失敗はlast-goodを表示したままread-only化しretryで復帰する", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-is-interactive",
      "true",
    );

    apiMocks.listEventParticipantsForProject.mockRejectedValueOnce(
      new Error("participants failed"),
    );
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });

    expect(
      await screen.findByTestId("chronicle-query-error"),
    ).toHaveTextContent("読み取り専用");
    expect(screen.getByTestId("viewport")).toHaveAttribute(
      "data-is-active",
      "true",
    );
    expect(screen.getByTestId("viewport")).toHaveAttribute(
      "data-is-interactive",
      "false",
    );

    apiMocks.listEventParticipantsForProject.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "再試行" }));
    await waitFor(() => {
      expect(screen.queryByTestId("chronicle-query-error")).toBeNull();
      expect(screen.getByTestId("viewport")).toHaveAttribute(
        "data-is-interactive",
        "true",
      );
    });
  });

  it("本文整合チェックの再読込失敗は直前結果を残したまま再試行できる", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent()]);
    seasonMocks.useSeasonConflicts.mockReturnValue({
      hasCalendar: false,
      calendar: null,
      conflicts: [],
      conflictIds: new Set<string>(),
      ageConflicts: [],
      ageConflictIds: new Set<string>(),
      saveCalendar: vi.fn(),
      ensureDefaultCalendar: vi.fn(),
      conflictStatus: "error",
      conflictLoadError: new Error("body read failed"),
      retryConflicts: seasonMocks.retryConflicts,
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    const alert = screen.getByTestId("chronicle-conflict-error");
    expect(alert).toHaveTextContent("直前の結果");
    fireEvent.click(alert.querySelector("button") as HTMLButtonElement);
    expect(seasonMocks.retryConflicts).toHaveBeenCalledTimes(1);
    expect(seasonMocks.useSeasonConflicts).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        scope: {
          workspacePath: "/workspace-a",
          openRevision: 1,
          projectId: "p1",
        },
      }),
    );
  });
});

describe("ChroniclePanel 手動の作成", () => {
  const existing = makeEvent();
  const created = makeEvent({ id: "new", ordinal: "a1" });

  beforeEach(async () => {
    apiMocks.listEvents.mockResolvedValue([existing]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-ids",
      "ea",
    );
  });

  function expectCreatedEvent() {
    expect(screen.getByTestId("viewport")).toHaveAttribute(
      "data-ids",
      "ea,new",
    );
  }

  it("作成が確定した後は、一覧に新しい項目が出て、操作の知らせは出ない", async () => {
    eventMocks.uiCreateEvent.mockImplementationOnce(async () => {
      apiMocks.listEvents.mockResolvedValue([existing, created]);
      useChronicleStore.getState().bumpRevision();
      return { id: created.id, title: created.title };
    });
    fireEvent.click(screen.getByTestId("toolbar-new"));
    await waitFor(expectCreatedEvent);
    expect(apiMocks.listEvents).toHaveBeenCalledTimes(2);
    expect(useChronicleStore.getState().selectedEventId).toBe("new");
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("作成の書込みが失敗したら、操作の知らせを 1 回出し、選択は変えない", async () => {
    eventMocks.uiCreateEvent.mockRejectedValueOnce(new Error("write"));
    fireEvent.click(screen.getByTestId("select-range-anchor-btn"));
    expect(useChronicleStore.getState().selectedEventId).toBe("ea");

    fireEvent.click(screen.getByTestId("toolbar-new"));
    await waitFor(() =>
      expect(toastMocks.error).toHaveBeenCalledExactlyOnceWith(
        "操作に失敗しました",
      ),
    );
    expect(useChronicleStore.getState().selectedEventId).toBe("ea");
    expect(screen.getByTestId("viewport")).toHaveAttribute("data-ids", "ea");
    expect(apiMocks.listEvents).toHaveBeenCalledOnce();
  });

  it("一覧の再取得が失敗しても、操作の知らせは出ず、年表の帯が出る", async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId("create-subday-btn"));
    });
    expect(eventMocks.uiCreateEvent).toHaveBeenCalledOnce();

    apiMocks.listEvents
      .mockRejectedValueOnce(new Error("refresh"))
      .mockResolvedValue([existing, created]);
    act(() => useChronicleStore.getState().bumpRevision());
    expect(await screen.findByTestId("chronicle-query-error")).toBeVisible();
    expect(apiMocks.listEvents).toHaveBeenCalledTimes(2);
    expect(toastMocks.error).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "再試行" }));
    await waitFor(expectCreatedEvent);
    expect(screen.queryByTestId("chronicle-query-error")).toBeNull();
    expect(apiMocks.listEvents).toHaveBeenCalledTimes(3);
  });
});

describe("ChroniclePanel mixed dated/undated axis", () => {
  it("undated proxy の選択を位置表示やToolbar新規作成へ流出させない", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        ordinal: "a0",
        startTime: 100,
        startGranularity: "day",
      }),
      makeEvent({
        id: "undated",
        ordinal: "a1",
        startTime: null,
        startGranularity: "none",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    fireEvent.click(screen.getByTestId("select-undated-btn"));

    expect(useChronicleStore.getState().selectedEventId).toBe("undated");
    expect(useChronicleStore.getState().selectedDay).toBeNull();
    expect(screen.queryByText(/位置:/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("toolbar-new"));
    await waitFor(() => {
      // 日時の無い選択の位置は使わず、最も後の日（100）の翌日に確度「不明」で置く。
      expect(eventMocks.uiCreateEvent).toHaveBeenCalledWith({
        title: "新しいイベント",
        startTime: 101,
        startGranularity: "day",
        precision: "unknown",
      });
    });
  });

  it("暦軸と期間表示を維持し、dated interval の横移動で開始・終了を同時にずらす", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        ordinal: "a0",
        startTime: 100,
        endTime: 110,
        startGranularity: "day",
        endGranularity: "day",
      }),
      makeEvent({
        id: "undated",
        ordinal: "a1",
        startTime: null,
        endTime: null,
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    const viewport = await screen.findByTestId("viewport");
    expect(viewport).toHaveAttribute("data-has-calendar-axis", "true");
    expect(viewport).toHaveAttribute("data-ea-is-interval", "true");

    fireEvent.click(screen.getByTestId("move-event-btn"));
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "ea",
          baseVersion: 0,
          startTime: 200,
          endTime: 210,
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("undated proxy の横 drop を実日付へ変換して永続化する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        ordinal: "a0",
        startTime: 100,
        startGranularity: "day",
      }),
      makeEvent({
        id: "undated",
        ordinal: "a1",
        startTime: null,
        startGranularity: "none",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-has-calendar-axis",
      "true",
    );
    fireEvent.click(screen.getByTestId("move-undated-event-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "undated",
          baseVersion: 0,
          startTime: 220,
          startGranularity: "day",
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("全件 undated の sequence 軸でも単独横 drop を実日付へ変換する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "undated",
        ordinal: "a0",
        startTime: null,
        startGranularity: "none",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-has-calendar-axis",
      "false",
    );
    fireEvent.click(screen.getByTestId("move-undated-event-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "undated",
          baseVersion: 0,
          startTime: 220,
          startGranularity: "day",
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("undated proxy の縦レーン移動では日付未設定を維持する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        ordinal: "a0",
        startTime: 100,
        startGranularity: "day",
      }),
      makeEvent({
        id: "undated",
        ordinal: "a1",
        startTime: null,
        startGranularity: "none",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    fireEvent.click(screen.getByTestId("move-undated-lane-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "undated",
          baseVersion: 0,
          primaryCodexId: "c2",
          laneGroup: "",
        },
        { suppressDocumentNotification: true },
      );
    });
    expect(eventMocks.uiUpdateEvent.mock.calls[0]?.[0]).not.toHaveProperty(
      "startTime",
    );
    expect(eventMocks.uiUpdateEvent.mock.calls[0]?.[0]).not.toHaveProperty(
      "startGranularity",
    );
  });

  it("hour zoom の単独 interval 移動で開始・終了の分を同量ずらす", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        ordinal: "a0",
        startTime: 100,
        startMinute: 360,
        endTime: 102,
        endMinute: 720,
        startGranularity: "time",
        endGranularity: "time",
      }),
      makeEvent({
        id: "undated",
        ordinal: "a1",
      }),
    ]);
    useChronicleStore.setState({
      pxPerDay: 2_000,
      viewStartDay: 100,
      axisMode: "calendar",
      viewProjectId: "p1",
      viewWorkspacePath: "/workspace-a",
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    fireEvent.click(screen.getByTestId("move-subday-event-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "ea",
          baseVersion: 0,
          startTime: 200,
          startMinute: 720,
          startGranularity: "time",
          endTime: 202,
          endMinute: 1_080,
          endGranularity: "time",
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("hour/minute rulerからの新規作成は同じ日の時刻をstartMinuteへ保持する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 100,
        startGranularity: "time",
      }),
    ]);
    useChronicleStore.setState({
      pxPerDay: 2_000,
      viewStartDay: 100,
      axisMode: "calendar",
      viewProjectId: "p1",
      viewWorkspacePath: "/workspace-a",
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    fireEvent.click(screen.getByTestId("create-subday-btn"));

    await waitFor(() => {
      expect(eventMocks.uiCreateEvent).toHaveBeenCalledWith({
        title: "新しいイベント",
        startTime: 200,
        startMinute: 720,
        startGranularity: "time",
        precision: "exact",
      });
    });
  });

  it("hour zoom の位置ステータスは端数日を HH:MM として表示する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 100,
        startMinute: 360,
        startGranularity: "time",
      }),
    ]);
    useChronicleStore.setState({
      pxPerDay: 2_000,
      viewStartDay: 100,
      axisMode: "calendar",
      viewProjectId: "p1",
      viewWorkspaceId: "workspace-a-id",
      viewWorkspacePath: "/workspace-a",
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedPosition(100.75);
    });

    const status = await screen.findByTestId("chronicle-status-bar");
    expect(status).toHaveTextContent("18:00");
    expect(status).not.toHaveTextContent("00:00");
  });
});

describe("ChroniclePanel project switch", () => {
  it("プロジェクト切替で新データ到着前に旧 events と選択を捨てる", async () => {
    // p1 は即解決、p2 は保留(=新データ未到着の状態を再現)。
    let resolveP2: (rows: EventRow[]) => void = () => {};
    const p2Pending = new Promise<EventRow[]>((res) => {
      resolveP2 = res;
    });
    apiMocks.listEvents.mockImplementation((pid: string) => {
      if (pid === "p1") return Promise.resolve([makeEvent({ id: "ea" })]);
      if (pid === "p2") return p2Pending;
      return Promise.resolve([]);
    });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    // p1 のデータが描画される（viewport が出る = events 1件）。
    const vp = await screen.findByTestId("viewport");
    expect(vp.getAttribute("data-n")).toBe("1");

    // 旧プロジェクトの出来事を選択しておく。
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });
    expect(useChronicleStore.getState().selectedEventId).toBe("ea");

    // p2 へ切替。新データはまだ来ない。
    act(() => {
      useProjectStore.setState({ currentProjectId: "p2" });
    });

    // 新データ到着前に旧 events は消えている（viewport 消失）し、選択も null。
    expect(screen.queryByTestId("viewport")).toBeNull();
    expect(useChronicleStore.getState().selectedEventId).toBeNull();

    // 後片付け（保留 promise を解決させてリーク回避）。
    await act(async () => {
      resolveP2([]);
      await p2Pending;
    });
  });

  it("同じprojectIdでもworkspace path/open revision切替で旧snapshotを同期遮断する", async () => {
    let resolveReopened: (rows: EventRow[]) => void = () => {};
    const reopened = new Promise<EventRow[]>((resolve) => {
      resolveReopened = resolve;
    });
    apiMocks.listEvents
      .mockResolvedValueOnce([makeEvent({ id: "ea" })])
      .mockReturnValueOnce(reopened);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-ids",
      "ea",
    );
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspace-b",
        workspaceOpenRevision: 2,
      });
    });

    expect(screen.queryByTestId("viewport")).toBeNull();
    expect(screen.getByTestId("chronicle-loading")).toBeTruthy();
    await waitFor(() => {
      expect(useChronicleStore.getState().selectedEventId).toBeNull();
    });

    await act(async () => {
      resolveReopened([makeEvent({ id: "eb" })]);
      await reopened;
    });
    expect(await screen.findByTestId("viewport")).toHaveAttribute(
      "data-ids",
      "eb",
    );
  });
});

describe("ChroniclePanel optimistic patch", () => {
  it("詳細の未指定は一件だけ日付を外し、次の編集に新しい版を使う", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ startTime: 10, startGranularity: "day", version: 4 }),
      makeEvent({ id: "eb" }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => useChronicleStore.getState().setSelectedEventId("ea"));
    fireEvent.change(screen.getByLabelText("開始の粒度"), {
      target: { value: "none" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("insp-version")).toHaveTextContent("5"),
    );
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledWith([
      { kind: "eventClearDate", eventId: "ea", baseVersion: 4 },
    ]);
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
    expect(screen.getByLabelText("開始の粒度")).toHaveValue("none");
    expect(screen.getByTestId("insp-precision")).toHaveTextContent("unknown");
    fireEvent.click(screen.getByTestId("patch-btn"));
    await waitFor(() =>
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        { eventId: "ea", baseVersion: 5, title: "新題" },
        { suppressDocumentNotification: true },
      ),
    );
    act(() => useChronicleStore.setState({ selectedEventIds: ["ea", "eb"] }));
    expect(screen.queryByLabelText("開始の粒度")).toBeNull();
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
  });

  it("日付を外せなければ、表示の日付と確度を一緒に戻す", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        startTime: 10,
        startGranularity: "day",
        precision: "approx",
      }),
    ]);
    bulkMocks.uiMutateChronicleBulk.mockRejectedValueOnce(new Error("failed"));
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => useChronicleStore.getState().setSelectedEventId("ea"));
    fireEvent.change(screen.getByLabelText("開始の粒度"), {
      target: { value: "none" },
    });
    await waitFor(() => expect(toastMocks.error).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText("開始の粒度")).toHaveValue("day");
    expect(screen.getByTestId("insp-precision")).toHaveTextContent("approx");
  });

  it("Inspector の開示シーン patch を保存し、secret は送らない", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", version: 4 }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("reveal-scene-patch-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "ea",
          baseVersion: 4,
          revealSceneId: "s1",
        },
        { suppressDocumentNotification: true },
      );
    });
    expect(eventMocks.uiUpdateEvent.mock.calls[0]?.[0]).not.toHaveProperty(
      "secret",
    );
  });

  it("real-event autosave carries the explicit preexisting-draft permit to uiUpdateEvent", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", version: 3 }),
    ]);

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("preexisting-draft-patch-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "ea",
          baseVersion: 3,
          title: "quiescing draft",
        },
        {
          suppressDocumentNotification: true,
          preexistingDraft: true,
        },
      );
    });
  });

  it("scene-event autosave carries the explicit preexisting-draft permit to treeStore", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });

    fireEvent.click(screen.getByTestId("preexisting-draft-patch-btn"));

    await waitFor(() => {
      expect(useTreeStore.getState().updateNodeTitle).toHaveBeenCalledWith(
        "sc1",
        "quiescing draft",
        { preexistingDraft: true },
      );
    });
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
  });

  it("uiUpdateEvent 失敗時に楽観更新を巻き戻し、エラーを通知する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題" }),
    ]);
    eventMocks.uiUpdateEvent.mockRejectedValueOnce(new Error("boom"));

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);

    await screen.findByTestId("viewport");

    // 出来事を選択して Inspector を表示。
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });
    expect(screen.getByTestId("insp-title").textContent).toBe("原題");

    // patch をトリガ → 楽観更新→失敗→巻き戻し。
    fireEvent.click(screen.getByTestId("patch-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("insp-title").textContent).toBe("原題");
    });
    expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
      {
        eventId: "ea",
        baseVersion: 0,
        title: "新題",
      },
      { suppressDocumentNotification: true },
    );
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
  });

  it("作者の欄の保存が続けて失敗しても、未確定の選択を戻さず、最後に確定した値へ戻す", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", authorRevealSceneId: null }),
    ]);
    const rejectors: Array<(error: Error) => void> = [];
    eventMocks.uiUpdateEvent
      .mockImplementationOnce(
        () => new Promise((_, reject) => rejectors.push(reject)),
      )
      .mockImplementationOnce(
        () => new Promise((_, reject) => rejectors.push(reject)),
      );

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    // s1 → s2 と続けて選ぶ（両方とも保存の応答を待つ間に）。
    fireEvent.click(screen.getByTestId("author-s1-btn"));
    await waitFor(() => expect(rejectors).toHaveLength(1));
    fireEvent.click(screen.getByTestId("author-s2-btn"));
    expect(screen.getByTestId("insp-author").textContent).toBe("s2");

    // 1件目の失敗：画面は s2 のまま（s2 は未確定の新しい選択）。2件目はその後に送られる。
    await act(async () => {
      rejectors[0]!(new Error("first failed"));
    });
    expect(screen.getByTestId("insp-author").textContent).toBe("s2");
    await waitFor(() => expect(rejectors).toHaveLength(2));

    // 2件目の失敗：未確定の s1 へ戻さず、最後に確定した値（指定なし）へ戻す。
    await act(async () => {
      rejectors[1]!(new Error("second failed"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-author").textContent).toBe("none");
    });
  });

  it("作者の開示場面の候補は、生きていて読む順に載る場面だけ（ゴミ箱の場面・ゴミ箱の下の場面・フォルダを除く）", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題" }),
    ]);
    const trashedAt = "2026-12-21T00:00:00.000Z";
    useTreeStore.setState({
      nodes: [
        makeScene({ id: "s-live", sortOrder: "a0" }),
        makeScene({ id: "f-live", nodeType: "folder", sortOrder: "a1" }),
        makeScene({ id: "s-in-folder", parentId: "f-live", sortOrder: "a0" }),
        makeScene({ id: "s-trashed", sortOrder: "a2", archivedAt: trashedAt }),
        makeScene({
          id: "f-trashed",
          nodeType: "folder",
          sortOrder: "a3",
          archivedAt: trashedAt,
        }),
        makeScene({
          id: "s-under-trashed",
          parentId: "f-trashed",
          sortOrder: "a0",
        }),
      ],
    });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    // 読む順（根から DFS）に載る生きた場面だけ。
    expect(screen.getByTestId("insp-author-scenes").textContent).toBe(
      "s-live,s-in-folder",
    );
  });

  it("A→B→A で最初の A だけ失敗しても、後の A の値を戻さず、成功した最後の A を残す", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", authorRevealSceneId: null }),
    ]);
    const settle: Array<{
      resolve: (value: { version: number }) => void;
      reject: (error: Error) => void;
    }> = [];
    eventMocks.uiUpdateEvent.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        }),
    );

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("author-s1-btn"));
    await waitFor(() => expect(settle).toHaveLength(1));
    fireEvent.click(screen.getByTestId("author-s2-btn"));
    fireEvent.click(screen.getByTestId("author-s1-btn"));

    // 最初の A が失敗しても、後の A が未確定の間は画面を戻さない。
    await act(async () => {
      settle[0]!.reject(new Error("first A failed"));
    });
    await waitFor(() => expect(settle).toHaveLength(2));
    expect(screen.getByTestId("insp-author").textContent).toBe("s1");

    // B の失敗も同様。
    await act(async () => {
      settle[1]!.reject(new Error("B failed"));
    });
    await waitFor(() => expect(settle).toHaveLength(3));
    expect(screen.getByTestId("insp-author").textContent).toBe("s1");

    // 最後の A が成功すれば、その値が確定して残る。
    await act(async () => {
      settle[2]!.resolve({ version: 2 });
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-author").textContent).toBe("s1");
    });
  });

  it("成功の後の失敗は、最後に確定した値（この場合は s1）へ戻す", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", authorRevealSceneId: null }),
    ]);
    const settle: Array<{
      resolve: (value: { version: number }) => void;
      reject: (error: Error) => void;
    }> = [];
    eventMocks.uiUpdateEvent.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        }),
    );

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("author-s1-btn"));
    await waitFor(() => expect(settle).toHaveLength(1));
    fireEvent.click(screen.getByTestId("author-s2-btn"));
    await act(async () => {
      settle[0]!.resolve({ version: 1 });
    });
    await waitFor(() => expect(settle).toHaveLength(2));
    await act(async () => {
      settle[1]!.reject(new Error("second failed"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-author").textContent).toBe("s1");
    });
  });

  it("別の欄の保存は互いに巻き戻さない（題の失敗は題だけ戻し、作者の欄の成功は残す）", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", authorRevealSceneId: null }),
    ]);
    const settle: Array<{
      resolve: (value: { version: number }) => void;
      reject: (error: Error) => void;
    }> = [];
    eventMocks.uiUpdateEvent.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        }),
    );

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("patch-btn"));
    await waitFor(() => expect(settle).toHaveLength(1));
    fireEvent.click(screen.getByTestId("author-s1-btn"));
    await act(async () => {
      settle[0]!.reject(new Error("title failed"));
    });
    await waitFor(() => expect(settle).toHaveLength(2));
    await act(async () => {
      settle[1]!.resolve({ version: 2 });
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-title").textContent).toBe("原題");
      expect(screen.getByTestId("insp-author").textContent).toBe("s1");
    });
  });

  it("pullで返ったversionを次の編集のbaseVersionへ進める", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", version: 7 }),
    ]);
    apiMocks.listSceneEvents.mockResolvedValue([
      { sceneId: "sc1", eventId: "ea" },
    ]);
    useTreeStore.setState({
      nodes: [makeScene({ id: "sc1", storyTimeOrder: "b0" })],
    });
    eventMocks.uiUpdateEvent
      .mockResolvedValueOnce({ version: 8 })
      .mockResolvedValueOnce({ version: 9 });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("pull-btn"));
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenNthCalledWith(
        1,
        {
          eventId: "ea",
          baseVersion: 7,
          ordinal: "b0",
        },
        { suppressDocumentNotification: true },
      );
    });

    fireEvent.click(screen.getByTestId("patch-btn"));
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenNthCalledWith(
        2,
        {
          eventId: "ea",
          baseVersion: 8,
          title: "新題",
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("rapid nudgeを同一eventのbulk chainで直列化し、latest versionと投影値を使う", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", startTime: 100, version: 0 }),
    ]);
    type BulkResult = {
      eventResults: Array<{
        kind: string;
        eventId: string;
        version: number | null;
      }>;
      sceneResults: Array<{
        kind: string;
        sceneId: string;
        updatedAt: string;
      }>;
      changeEventUid: string;
      undoJournalId: string;
    };
    let resolveFirst: (result: BulkResult) => void = () => {};
    const firstWrite = new Promise<BulkResult>((resolve) => {
      resolveFirst = resolve;
    });
    bulkMocks.uiMutateChronicleBulk
      .mockImplementationOnce(() => firstWrite)
      .mockResolvedValueOnce({
        eventResults: [{ kind: "eventSetDate", eventId: "ea", version: 2 }],
        sceneResults: [],
        changeEventUid: "change-2",
        undoJournalId: "undo-2",
      });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });

    fireEvent.click(screen.getByTestId("rapid-nudge-btn"));
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenNthCalledWith(1, [
      {
        kind: "eventSetDate",
        eventId: "ea",
        baseVersion: 0,
        startTime: 101,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
    ]);
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();

    await act(async () => {
      resolveFirst({
        eventResults: [{ kind: "eventSetDate", eventId: "ea", version: 1 }],
        sceneResults: [],
        changeEventUid: "change-1",
        undoJournalId: "undo-1",
      });
      await firstWrite;
    });
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(2);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenNthCalledWith(2, [
      {
        kind: "eventSetDate",
        eventId: "ea",
        baseVersion: 1,
        startTime: 102,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
    ]);
  });

  it("titleとdetailの並行patchを直列化し、後続失敗でも成功済みversionへ後退しない", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", detail: "旧詳細", version: 5 }),
    ]);
    let resolveTitle: (result: { version: number }) => void = () => {};
    const titleWrite = new Promise<{ version: number }>((resolve) => {
      resolveTitle = resolve;
    });
    eventMocks.uiUpdateEvent
      .mockImplementationOnce(() => titleWrite)
      .mockRejectedValueOnce(new Error("detail failed"));

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });

    fireEvent.click(screen.getByTestId("parallel-patch-btn"));
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledTimes(1);
    });
    expect(eventMocks.uiUpdateEvent).toHaveBeenNthCalledWith(
      1,
      {
        eventId: "ea",
        baseVersion: 5,
        title: "並行題",
      },
      { suppressDocumentNotification: true },
    );

    await act(async () => {
      resolveTitle({ version: 6 });
      await titleWrite;
    });
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledTimes(2);
    });
    expect(eventMocks.uiUpdateEvent).toHaveBeenNthCalledWith(
      2,
      {
        eventId: "ea",
        baseVersion: 6,
        detail: "並行詳細",
      },
      { suppressDocumentNotification: true },
    );
    await waitFor(() => {
      expect(inspectorMocks.detailRejected).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("insp-title").textContent).toBe("並行題");
      expect(screen.getByTestId("insp-detail").textContent).toBe("旧詳細");
      expect(screen.getByTestId("insp-version").textContent).toBe("6");
    });
  });

  it("Draft通常patchは永続化失敗を呼び出し元へ伝播する", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    eventMocks.uiUpdateEvent.mockRejectedValueOnce(new Error("draft failed"));

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });

    fireEvent.click(screen.getByTestId("draft-patch-btn"));
    await waitFor(() => {
      expect(inspectorMocks.draftRejected).toHaveBeenCalledTimes(1);
    });
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
  });
});

describe("ChroniclePanel の版を読み直して書く詳細の保存", () => {
  async function openSelected() {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", detail: "旧詳細", version: 5 }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });
  }

  it("知っている版との大きい方にせず、読み直した版で書く", async () => {
    await openSelected();
    inspectorMocks.resolveBaseVersion.mockResolvedValue(3);
    eventMocks.uiUpdateEvent.mockResolvedValue({ version: 4 });

    fireEvent.click(screen.getByTestId("resolved-detail-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        { eventId: "ea", baseVersion: 3, detail: "確認詳細" },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("書かないと決まった時は書かず、知らせを重ねない", async () => {
    await openSelected();
    inspectorMocks.resolveBaseVersion.mockRejectedValue(
      new AlreadyNotifiedSaveError("held"),
    );

    fireEvent.click(screen.getByTestId("resolved-detail-btn"));

    await waitFor(() => {
      expect(inspectorMocks.detailRejected).toHaveBeenCalledTimes(1);
    });
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

describe("ChroniclePanel の保存の通知", () => {
  it("本文を運ばない題の保存だけが保存前の版を知らせる", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", detail: "旧詳細", version: 5 }),
    ]);
    eventMocks.uiUpdateEvent
      .mockResolvedValueOnce({ version: 6 })
      .mockResolvedValueOnce({ version: 7 });
    // 最後の引数は、本文を運ばない保存だけが渡す保存前の版。
    const from: (number | undefined)[] = [];
    const key = { kind: "chronicle-event" as const, id: "ea" };
    const peer = createEditorInstanceId("peer-watch");
    registerPersistedBindingHandler(key, peer, (...args) => {
      from.push(args[3]);
    });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });
    fireEvent.click(screen.getByTestId("parallel-patch-btn"));

    await waitFor(() => {
      expect(from).toEqual([5, undefined]);
    });
    unregisterPersistedBindingHandler(key, peer);
  });

  it("参加者の保存は保存前の版を知らせる", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", version: 5 }),
    ]);
    eventMocks.uiSetEventParticipants.mockResolvedValueOnce({ version: 6 });
    const seen: { to: number; from: number | undefined }[] = [];
    const key = { kind: "chronicle-event" as const, id: "ea" };
    const peer = createEditorInstanceId("peer-watch");
    registerPersistedBindingHandler(key, peer, (binding, _c, _x, from) => {
      seen.push({
        to: (binding as { loadedVersion: number }).loadedVersion,
        from,
      });
    });

    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });
    fireEvent.click(screen.getByTestId("participants-btn"));

    await waitFor(() => {
      expect(seen).toEqual([{ to: 6, from: 5 }]);
    });
    unregisterPersistedBindingHandler(key, peer);
  });
});

describe("ChroniclePanel の参加者の続けての操作", () => {
  /** 参加者の DB を持つ差し替え。最初の書き込みは `release` まで返さない。 */
  function participantDb(initial: Record<string, string[]>) {
    const rows = { ...initial };
    let release!: () => void;
    let held: Promise<void> | null = new Promise((resolve) => {
      release = resolve;
    });
    apiMocks.listEventParticipantsForProject.mockImplementation(
      async (_projectId: string, eventIds?: string[]) =>
        Object.entries(rows)
          .filter(([eventId]) => !eventIds || eventIds.includes(eventId))
          .flatMap(([eventId, ids]) =>
            ids.map((codexEntryId) => ({ eventId, codexEntryId, role: null })),
          ),
    );
    eventMocks.uiSetEventParticipants.mockImplementation(
      async (
        eventId: string,
        ids: string[],
        options: { baseVersion: number },
      ) => {
        const wait = held;
        held = null;
        if (wait) await wait;
        rows[eventId] = ids;
        return { version: options.baseVersion + 1 };
      },
    );
    return { rows, release: () => release() };
  }

  async function openEventA() {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", version: 5 }),
      makeEvent({ id: "eb", version: 3 }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });
  }

  const click = (testId: string) => fireEvent.click(screen.getByTestId(testId));

  const writes = () =>
    eventMocks.uiSetEventParticipants.mock.calls.map(
      ([eventId, ids, options]) => [eventId, ids, options.baseVersion],
    );

  it.each([
    {
      name: "足す→足す",
      initial: ["a"],
      first: "participants-btn",
      second: "participants-add-c2-btn",
      final: ["a", "c1", "c2"],
    },
    {
      name: "足す→外す",
      initial: ["a"],
      first: "participants-btn",
      second: "participants-remove-a-btn",
      final: ["c1"],
    },
    {
      name: "外す→外す",
      initial: ["a", "c1"],
      first: "participants-remove-c1-btn",
      second: "participants-remove-a-btn",
      final: [],
    },
  ])(
    "1 件目の応答前の操作も、先の結果に当てはめる（$name）",
    async ({ initial, first, second, final }) => {
      const db = participantDb({ ea: initial });
      await openEventA();
      click(first);
      await waitFor(() => expect(writes()).toHaveLength(1));
      click(second);
      await act(async () => db.release());
      await waitFor(() => expect(writes()).toHaveLength(2));
      await waitFor(() => expect(db.rows.ea).toEqual(final));
      expect(writes().map(([, , base]) => base)).toEqual([5, 6]);
      expect(toastMocks.error).not.toHaveBeenCalled();
    },
  );

  it("1 件目が失敗したら、2 件目は失敗した操作を含めない", async () => {
    const db = participantDb({ ea: ["a"] });
    await openEventA();
    eventMocks.uiSetEventParticipants.mockRejectedValueOnce(
      new Error("write failed"),
    );
    click("participants-btn");
    click("participants-add-c2-btn");
    await act(async () => db.release());
    await waitFor(() => expect(db.rows.ea).toEqual(["a", "c2"]));
    expect(toastMocks.error).toHaveBeenCalledTimes(1);
  });

  it("保存中に別の出来事を選んでも、それぞれの出来事に当てはめる", async () => {
    const db = participantDb({ ea: ["a"], eb: ["b"] });
    await openEventA();
    click("participants-btn");
    await waitFor(() => expect(writes()).toHaveLength(1));
    act(() => {
      useChronicleStore.getState().setSelectedEventId("eb");
    });
    click("participants-add-c2-btn");
    await act(async () => db.release());
    await waitFor(() => {
      expect(db.rows.ea).toEqual(["a", "c1"]);
      expect(db.rows.eb).toEqual(["b", "c2"]);
    });
  });

  it("変化の無い操作は書かない", async () => {
    participantDb({ ea: ["c1"] });
    await openEventA();
    click("participants-btn");
    click("participants-remove-a-btn");
    await waitFor(() =>
      expect(
        apiMocks.listEventParticipantsForProject.mock.calls.filter(
          ([, eventIds]) => eventIds?.[0] === "ea",
        ),
      ).toHaveLength(2),
    );
    expect(eventMocks.uiSetEventParticipants).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });
});

describe("ChroniclePanel の他の面の保存の後", () => {
  it("再読込みの後の題の保存は、新しい版を基点にする", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", version: 5 }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelectedEventId("ea");
    });
    // 中央の本文の保存（tracked-write）は版を進めて年表の再読込みを起こす。
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", title: "原題", version: 6 }),
    ]);
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-version").textContent).toBe("6");
    });
    fireEvent.click(screen.getByTestId("patch-btn"));
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        { eventId: "ea", baseVersion: 6, title: "新題" },
        { suppressDocumentNotification: true },
      );
    });
  });
});

describe("ChroniclePanel scene link", () => {
  it("onLinkScene で uiLinkSceneEvent(sceneId, eventId) を呼び、成功後に再ロードする", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    eventMocks.uiLinkSceneEvent.mockImplementationOnce(async () => {
      // Production の tracked-write wrapper が成功時に revision を1回だけ更新する。
      useChronicleStore.getState().bumpRevision();
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    const before = apiMocks.listSceneEvents.mock.calls.length;
    fireEvent.click(screen.getByTestId("link-btn"));

    await waitFor(() => {
      expect(eventMocks.uiLinkSceneEvent).toHaveBeenCalledWith("s1", "ea");
    });
    // tracked-write の revision bump だけで scene 橋を1回読み直し、Panel 側から
    // 重複 refresh を発行しない。
    await waitFor(() => {
      expect(apiMocks.listSceneEvents.mock.calls.length).toBe(before + 1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(apiMocks.listSceneEvents.mock.calls.length).toBe(before + 1);
    expect(toastMocks.error).not.toHaveBeenCalled();
    // scene 優先: シーン側プロパティへは書き戻さない。
    expect(useTreeStore.getState().updateChronicleDate).not.toHaveBeenCalled();
  });

  it("イベント優先リンクはイベントの日付/POV/場所をシーンへ同期する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 50,
        startGranularity: "day",
        primaryCodexId: "c1",
        locationCodexId: "loc1",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("link-event-btn"));

    await waitFor(() => {
      expect(eventMocks.uiLinkSceneEvent).toHaveBeenCalledWith("s1", "ea");
    });
    expect(useTreeStore.getState().updateChronicleDate).toHaveBeenCalledWith(
      "s1",
      expect.objectContaining({ chronicleStartTime: 50 }),
    );
    expect(useTreeStore.getState().updatePovCharacter).toHaveBeenCalledWith(
      "s1",
      "c1",
    );
    expect(useTreeStore.getState().updateLocation).toHaveBeenCalledWith(
      "s1",
      "loc1",
    );
  });

  it("onUnlinkScene 失敗時はエラーを通知する", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    eventMocks.uiUnlinkSceneEvent.mockRejectedValueOnce(new Error("boom"));
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });

    fireEvent.click(screen.getByTestId("unlink-btn"));

    await waitFor(() => {
      expect(eventMocks.uiUnlinkSceneEvent).toHaveBeenCalledWith("s1", "ea");
    });
    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    });
  });

  describe("quarantine の拒否（PUB-G #36 の引継ぎ）", () => {
    const quarantined = () =>
      Object.assign(new Error("WORKSPACE_QUARANTINED: fenced"), {
        code: "WORKSPACE_QUARANTINED",
      });

    it("出来事の patch: 汎用の失敗 toast の代わりに sticky の案内を出し、cause を AlreadyNotifiedSaveError に載せる", async () => {
      const cause = quarantined();
      apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
      eventMocks.uiUpdateEvent.mockRejectedValueOnce(cause);
      useProjectStore.setState({ currentProjectId: "p1" });
      render(<ChroniclePanel />);
      await screen.findByTestId("viewport");
      act(() => {
        useChronicleStore.getState().setSelectedEventId("ea");
      });

      fireEvent.click(screen.getByTestId("draft-patch-btn"));
      await waitFor(() => {
        expect(inspectorMocks.draftRejected).toHaveBeenCalledTimes(1);
      });
      const rejected = inspectorMocks.draftRejected.mock.calls[0]?.[0];
      expect(rejected).toBeInstanceOf(AlreadyNotifiedSaveError);
      expect((rejected as AlreadyNotifiedSaveError).cause).toBe(cause);
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          id: "autosave-workspace-quarantined",
          duration: Infinity,
        }),
      );
    });

    it("scene-event の patch でも同じ（案内に置き換え、cause を載せる）", async () => {
      const cause = quarantined();
      apiMocks.listEvents.mockResolvedValue([]);
      useTreeStore.setState({
        nodes: [makeScene({ id: "sc1" })],
        updateNodeTitle: vi.fn().mockRejectedValue(cause),
      });
      useProjectStore.setState({ currentProjectId: "p1" });
      render(<ChroniclePanel />);
      await screen.findByTestId("viewport");
      act(() => {
        useChronicleStore.setState({ selectedEventId: "scene:sc1" });
      });

      fireEvent.click(screen.getByTestId("draft-patch-btn"));
      await waitFor(() => {
        expect(inspectorMocks.draftRejected).toHaveBeenCalledTimes(1);
      });
      const rejected = inspectorMocks.draftRejected.mock.calls[0]?.[0];
      expect(rejected).toBeInstanceOf(AlreadyNotifiedSaveError);
      expect((rejected as AlreadyNotifiedSaveError).cause).toBe(cause);
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ id: "autosave-workspace-quarantined" }),
      );
    });

    it("quarantine 以外は従来の toast（案内の id なし）で、cause に元の error が乗る", async () => {
      const cause = new Error("draft failed");
      apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
      eventMocks.uiUpdateEvent.mockRejectedValueOnce(cause);
      useProjectStore.setState({ currentProjectId: "p1" });
      render(<ChroniclePanel />);
      await screen.findByTestId("viewport");
      act(() => {
        useChronicleStore.getState().setSelectedEventId("ea");
      });

      fireEvent.click(screen.getByTestId("draft-patch-btn"));
      await waitFor(() => {
        expect(inspectorMocks.draftRejected).toHaveBeenCalledTimes(1);
      });
      const rejected = inspectorMocks.draftRejected.mock.calls[0]?.[0];
      expect((rejected as AlreadyNotifiedSaveError).cause).toBe(cause);
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
      expect(toastMocks.error).toHaveBeenCalledWith(expect.any(String));
    });
  });
});

function makeScene(over: Partial<TreeNodeData> = {}): TreeNodeData {
  return {
    id: "sc1",
    projectId: "p1",
    parentId: null,
    nodeType: "scene",
    title: "旅立ち",
    synopsis: null,
    intent: null,
    sortOrder: "a0",
    status: "draft",
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    chronicleStartTime: 100,
    chronicleStartMinute: null,
    chronicleStartGranularity: "day",
    chronicleEndTime: null,
    chronicleEndMinute: null,
    chronicleEndGranularity: "none",
    chroniclePrecision: "exact",
    charCount: 0,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

describe("ChroniclePanel scene-event union", () => {
  it("作中日付を持つシーンは実イベント0でもトークンとして現れる", async () => {
    apiMocks.listEvents.mockResolvedValue([]); // 実イベントなし
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    const vp = await screen.findByTestId("viewport");
    expect(vp.getAttribute("data-n")).toBe("1"); // scene-event 1件
  });

  it("scene-eventのviewport選択はunion rowのsubday位置とPOV laneを保持する", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({
      nodes: [
        makeScene({
          id: "sc1",
          povCharacterId: "c1",
          chronicleStartTime: 100,
          chronicleStartMinute: 720,
          chronicleStartGranularity: "time",
        }),
      ],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    fireEvent.click(screen.getByTestId("select-scene-btn"));

    const state = useChronicleStore.getState();
    expect(state.selectedEventId).toBe("scene:sc1");
    expect(state.selectedDay).toBeCloseTo(100.5);
    expect(state.selectedLaneKey).toBe("c1");
  });

  it("Shift範囲選択はscene-eventを時間順の終端として含める", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 50,
        startGranularity: "day",
      }),
      makeEvent({
        id: "between",
        ordinal: "a1",
        startTime: 75,
        startGranularity: "day",
      }),
      makeEvent({
        id: "after",
        ordinal: "a2",
        startTime: 125,
        startGranularity: "day",
      }),
    ]);
    useTreeStore.setState({
      nodes: [
        makeScene({
          id: "sc1",
          chronicleStartTime: 100,
          chronicleStartMinute: 720,
          chronicleStartGranularity: "time",
        }),
      ],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    fireEvent.click(screen.getByTestId("select-range-anchor-btn"));
    fireEvent.click(screen.getByTestId("shift-select-scene-btn"));

    const state = useChronicleStore.getState();
    expect(state.selectedEventIds).toEqual(["ea", "between", "scene:sc1"]);
    expect(state.selectedEventId).toBe("scene:sc1");
    expect(state.selectedEventIds).not.toContain("after");
  });

  it("scene-event 選択で isScene モードになり、編集はツリーストアへ書き戻す（uiUpdateEvent は呼ばない）", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });
    expect(screen.getByTestId("insp-is-scene").textContent).toBe("yes");

    fireEvent.click(screen.getByTestId("patch-btn")); // onPatch({title:"新題"})
    await waitFor(() => {
      expect(useTreeStore.getState().updateNodeTitle).toHaveBeenCalledWith(
        "sc1",
        "新題",
      );
    });
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
  });

  it("scene-event の削除は作中日付クリア（uiDeleteEvent は呼ばない）", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });

    fireEvent.click(screen.getByTestId("delete-btn"));
    await waitFor(() => {
      expect(useTreeStore.getState().updateChronicleDate).toHaveBeenCalledWith(
        "sc1",
        expect.objectContaining({ chronicleStartTime: null }),
      );
    });
    expect(eventMocks.uiDeleteEvent).not.toHaveBeenCalled();
  });

  it("scene-event のドラッグ再配置は作中日付へ書き戻す（uiUpdateEvent は呼ばない）", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({
      nodes: [makeScene({ id: "sc1", chronicleStartTime: 100 })],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    fireEvent.click(screen.getByTestId("move-scene-btn")); // onMoveEvent("scene:sc1",200,null)
    await waitFor(() => {
      expect(useTreeStore.getState().updateChronicleDate).toHaveBeenCalledWith(
        "sc1",
        expect.objectContaining({ chronicleStartTime: 200 }),
      );
    });
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
  });

  it("コンテキストメニュー削除も scene-event は作中日付クリア（uiDeleteEvent は呼ばない）", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    fireEvent.click(screen.getByTestId("ctx-delete-scene-btn"));
    await waitFor(() => {
      expect(useTreeStore.getState().updateChronicleDate).toHaveBeenCalledWith(
        "sc1",
        expect.objectContaining({ chronicleStartTime: null }),
      );
    });
    expect(eventMocks.uiDeleteEvent).not.toHaveBeenCalled();
  });

  it("一括削除は scene=日付クリア / 実event=削除 を1つの原子操作へまとめる", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelection(["ea", "scene:sc1"], "ea"); // 実+scene 混在
    });

    fireEvent.click(screen.getByTestId("bulk-delete"));
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledWith([
        {
          kind: "eventDelete",
          eventId: "ea",
          baseVersion: 0,
        },
        {
          kind: "sceneClearDate",
          sceneId: "sc1",
          baseUpdatedAt: NOW,
        },
      ]);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
    expect(eventMocks.uiDeleteEvent).not.toHaveBeenCalled();
    expect(
      useTreeStore.getState().nodes.find((node) => node.id === "sc1"),
    ).toEqual(
      expect.objectContaining({
        chronicleStartTime: null,
        chronicleStartMinute: null,
        chronicleStartGranularity: "none",
        chronicleEndTime: null,
        chronicleEndMinute: null,
        chronicleEndGranularity: "none",
        updatedAt: "2026-06-27T00:00:01.000Z",
      }),
    );
    expect(useTreeStore.getState().updateChronicleDate).not.toHaveBeenCalled();
    expect(useChronicleStore.getState().selectedEventIds).toEqual([]);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("一括レーン割当は scene=POV更新 / 実event=lane更新 を1つの原子操作へまとめる", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useTreeStore.setState({
      nodes: [makeScene({ id: "sc1", povCharacterId: "c-old" })],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelection(["ea", "scene:sc1"], "ea");
    });

    fireEvent.click(screen.getByTestId("bulk-unassign")); // handleBulkAssign("")
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledWith([
        {
          kind: "eventSetLane",
          eventId: "ea",
          baseVersion: 0,
          primaryCodexId: null,
          laneGroup: null,
        },
        {
          kind: "sceneSetPov",
          sceneId: "sc1",
          baseUpdatedAt: NOW,
          povCharacterId: null,
        },
      ]);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
    expect(useTreeStore.getState().updatePovCharacter).not.toHaveBeenCalled();
    expect(
      useTreeStore.getState().nodes.find((node) => node.id === "sc1"),
    ).toEqual(
      expect.objectContaining({
        povCharacterId: null,
        updatedAt: "2026-06-27T00:00:01.000Z",
      }),
    );
  });

  it("原子一括操作の失敗時はscene投影も選択も部分更新しない", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    bulkMocks.uiMutateChronicleBulk.mockRejectedValueOnce(
      new Error("version conflict"),
    );
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelection(["ea", "scene:sc1"], "ea");
    });

    fireEvent.click(screen.getByTestId("bulk-delete"));
    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledTimes(1);
    });
    expect(useChronicleStore.getState().selectedEventIds).toEqual([
      "ea",
      "scene:sc1",
    ]);
    expect(
      useTreeStore.getState().nodes.find((node) => node.id === "sc1"),
    ).toEqual(
      expect.objectContaining({
        chronicleStartTime: 100,
        updatedAt: NOW,
      }),
    );
    expect(eventMocks.uiDeleteEvent).not.toHaveBeenCalled();
    expect(useTreeStore.getState().updateChronicleDate).not.toHaveBeenCalled();
  });

  it("bulk応答待ち中に新しいscene更新が入った場合は古い結果を投影しない", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useTreeStore.setState({
      nodes: [makeScene({ id: "sc1", povCharacterId: "c-old" })],
    });
    let resolveBulk: (
      result: Awaited<ReturnType<typeof bulkMocks.uiMutateChronicleBulk>>,
    ) => void = () => {};
    const pending = new Promise<
      Awaited<ReturnType<typeof bulkMocks.uiMutateChronicleBulk>>
    >((resolve) => {
      resolveBulk = resolve;
    });
    bulkMocks.uiMutateChronicleBulk.mockReturnValueOnce(pending);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelection(["ea", "scene:sc1"], "ea");
    });

    fireEvent.click(screen.getByTestId("bulk-unassign"));
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
    });
    act(() => {
      useTreeStore.setState((state) => ({
        nodes: state.nodes.map((node) =>
          node.id === "sc1"
            ? {
                ...node,
                povCharacterId: "c-newer",
                updatedAt: "2026-06-27T00:00:02.000Z",
              }
            : node,
        ),
      }));
    });
    await act(async () => {
      resolveBulk({
        eventResults: [
          {
            kind: "eventSetLane",
            eventId: "ea",
            version: 1,
          },
        ],
        sceneResults: [
          {
            kind: "sceneSetPov",
            sceneId: "sc1",
            updatedAt: "2026-06-27T00:00:01.000Z",
          },
        ],
        changeEventUid: "change-1",
        undoJournalId: "undo-1",
      });
      await pending;
    });

    expect(
      useTreeStore.getState().nodes.find((node) => node.id === "sc1"),
    ).toEqual(
      expect.objectContaining({
        povCharacterId: "c-newer",
        updatedAt: "2026-06-27T00:00:02.000Z",
      }),
    );
  });

  it("未割当グループのレーン割当も複数eventを1つの原子操作へまとめる", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", laneGroup: "group-1", version: 2 }),
      makeEvent({
        id: "eb",
        ordinal: "a1",
        laneGroup: "group-1",
        version: 4,
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");

    fireEvent.click(screen.getByTestId("assign-group-btn"));
    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledWith([
        {
          kind: "eventSetLane",
          eventId: "ea",
          baseVersion: 2,
          primaryCodexId: "c1",
          laneGroup: null,
        },
        {
          kind: "eventSetLane",
          eventId: "eb",
          baseVersion: 4,
          primaryCodexId: "c1",
          laneGroup: null,
        },
      ]);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(1);
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
  });

  it("複数Event/Sceneの連続nudgeを原子bulkへ直列化し、返却tokenを次回へ継承する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 10,
        startGranularity: "day",
        version: 2,
      }),
    ]);
    useTreeStore.setState({
      nodes: [
        makeScene({
          id: "sc1",
          chronicleStartTime: 100,
          chronicleStartGranularity: "day",
        }),
      ],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.getState().setSelection(["ea", "scene:sc1"], "ea");
    });

    fireEvent.click(screen.getByTestId("rapid-nudge-btn"));

    await waitFor(() => {
      expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenCalledTimes(2);
    });
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenNthCalledWith(1, [
      {
        kind: "eventSetDate",
        eventId: "ea",
        baseVersion: 2,
        startTime: 11,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
      {
        kind: "sceneSetDate",
        sceneId: "sc1",
        baseUpdatedAt: NOW,
        startTime: 101,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
    ]);
    expect(bulkMocks.uiMutateChronicleBulk).toHaveBeenNthCalledWith(2, [
      {
        kind: "eventSetDate",
        eventId: "ea",
        baseVersion: 3,
        startTime: 12,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
      {
        kind: "sceneSetDate",
        sceneId: "sc1",
        baseUpdatedAt: "2026-06-27T00:00:01.000Z",
        startTime: 102,
        startMinute: null,
        startGranularity: "day",
        endTime: null,
        endMinute: null,
        endGranularity: "none",
      },
    ]);
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
    expect(
      useTreeStore.getState().nodes.find((node) => node.id === "sc1"),
    ).toEqual(
      expect.objectContaining({
        chronicleStartTime: 102,
        updatedAt: "2026-06-27T00:00:01.000Z",
      }),
    );
  });

  it("通常イベント選択は isScene=no のまま", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });
    expect(screen.getByTestId("insp-is-scene").textContent).toBe("no");
  });
});

describe("ChroniclePanel シーンを開く / 選択伝播", () => {
  it("scene-event 選択で Timeline とアクティブシーンが該当シーンへ同期する", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });
    await waitFor(() => {
      expect(useTimelineStore.getState().selectedNodeIds).toContain("sc1");
    });
    expect(useTreeStore.getState().activeSceneId).toBe("sc1");
  });

  it("イベント選択解除で、同期していた Timeline 選択も解除する（related 薄リング残留の防止）", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });
    await waitFor(() => {
      expect(useTimelineStore.getState().selectedNodeIds).toContain("sc1");
    });
    // 選択解除 → 自分が同期した Timeline 選択も外れる（薄い related リングを残さない）。
    act(() => {
      useChronicleStore.setState({
        selectedEventId: null,
        selectedEventIds: [],
      });
    });
    await waitFor(() => {
      expect(useTimelineStore.getState().selectedNodeIds).toEqual([]);
    });
  });

  it("ユーザーが Timeline で直接選び直した選択は、イベント選択解除で消さない", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({
      nodes: [makeScene({ id: "sc1" }), makeScene({ id: "sc2" })],
    });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });
    await waitFor(() => {
      expect(useTimelineStore.getState().selectedNodeIds).toContain("sc1");
    });
    // ユーザーが Timeline 側で別 scene を選び直す（chronicle の同期とは別経路）。
    act(() => {
      useTimelineStore.getState().selectNode("sc2");
    });
    act(() => {
      useChronicleStore.setState({
        selectedEventId: null,
        selectedEventIds: [],
      });
    });
    // sc2（ユーザー選択）は据え置き（自分が同期した sc1 とは違うので触らない）。
    await waitFor(() => {
      expect(useTimelineStore.getState().selectedNodeIds).toEqual(["sc2"]);
    });
  });

  it("scene-event はインスペクタの「シーンを開く」で openPinned する", async () => {
    apiMocks.listEvents.mockResolvedValue([]);
    useTreeStore.setState({ nodes: [makeScene({ id: "sc1" })] });
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "scene:sc1" });
    });
    expect(screen.getByTestId("insp-can-open").textContent).toBe("yes");
    fireEvent.click(screen.getByTestId("open-scene-btn"));
    expect(tabMocks.openPinned).toHaveBeenCalledWith("sc1");
  });

  it("リンク済み実イベントも該当シーンを開け、選択で同期する", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    apiMocks.listSceneEvents.mockResolvedValue([
      { sceneId: "scLinked", eventId: "ea" },
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("insp-can-open").textContent).toBe("yes");
    });
    fireEvent.click(screen.getByTestId("open-scene-btn"));
    expect(tabMocks.openPinned).toHaveBeenCalledWith("scLinked");
    expect(useTreeStore.getState().activeSceneId).toBe("scLinked");
  });

  it("scene 紐付けの無いイベントは「シーンを開く」を出さない", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    apiMocks.listSceneEvents.mockResolvedValue([]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({ selectedEventId: "ea" });
    });
    expect(screen.getByTestId("insp-can-open").textContent).toBe("no");
  });
});

describe("ChroniclePanel a11y announce（読み込み完了 / ズームレベル）", () => {
  it("プロジェクト読み込み完了で announce し、revision 再取得では鳴らさない", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea" }),
      makeEvent({ id: "eb" }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    await waitFor(() => {
      expect(announceMocks.announce).toHaveBeenCalledTimes(1);
    });
    expect(String(announceMocks.announce.mock.calls[0][0])).toContain("2");

    // undo/CRUD 由来の再取得（revision bump）では読み込み announce を繰り返さない。
    const before = apiMocks.listEvents.mock.calls.length;
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    await waitFor(() => {
      expect(apiMocks.listEvents.mock.calls.length).toBeGreaterThan(before);
    });
    await screen.findByTestId("viewport");
    expect(announceMocks.announce).toHaveBeenCalledTimes(1);
  });

  it("ズーム（pxPerDay 変化）は debounce 後に1回だけ announce、パンでは鳴らさない", async () => {
    apiMocks.listEvents.mockResolvedValue([makeEvent({ id: "ea" })]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    await waitFor(() => {
      expect(announceMocks.announce).toHaveBeenCalledTimes(1); // 読み込み分
    });
    announceMocks.announce.mockClear();

    // ズーム連打 → debounce（400ms）内は無音、経過後に1回だけ。
    fireEvent.click(screen.getByTestId("zoom-btn"));
    fireEvent.click(screen.getByTestId("zoom-btn"));
    expect(announceMocks.announce).not.toHaveBeenCalled();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    expect(announceMocks.announce).toHaveBeenCalledTimes(1);
    expect(String(announceMocks.announce.mock.calls[0][0])).toContain("ズーム");

    // パン（pxPerDay 同値・viewStartDay のみ変化）では announce しない。
    announceMocks.announce.mockClear();
    fireEvent.click(screen.getByTestId("pan-btn"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    expect(announceMocks.announce).not.toHaveBeenCalled();
  });
});

describe("ChroniclePanel キーボード期間端伸縮（onResizeSelectedBy）", () => {
  it("選択中の期間イベントの終了端を差分で patch する", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({
        id: "ea",
        startTime: 100,
        endTime: 110,
        startGranularity: "day",
        endGranularity: "day",
      }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({
        selectedEventId: "ea",
        selectedEventIds: ["ea"],
      });
    });
    fireEvent.click(screen.getByTestId("resize-end-btn")); // ("end", +5)
    await waitFor(() => {
      expect(eventMocks.uiUpdateEvent).toHaveBeenCalledWith(
        {
          eventId: "ea",
          baseVersion: 0,
          endTime: 115,
        },
        { suppressDocumentNotification: true },
      );
    });
  });

  it("点イベント（endTime なし）は対象外（patch しない）", async () => {
    apiMocks.listEvents.mockResolvedValue([
      makeEvent({ id: "ea", startTime: 100, startGranularity: "day" }),
    ]);
    useProjectStore.setState({ currentProjectId: "p1" });
    render(<ChroniclePanel />);
    await screen.findByTestId("viewport");
    act(() => {
      useChronicleStore.setState({
        selectedEventId: "ea",
        selectedEventIds: ["ea"],
      });
    });
    fireEvent.click(screen.getByTestId("resize-end-btn"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(eventMocks.uiUpdateEvent).not.toHaveBeenCalled();
  });
});
