import { useCallback, useEffect, useRef, useState } from "react";
import { useIsPresent } from "motion/react";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import type { Modifier } from "@dnd-kit/core";
import { getEventCoordinates } from "@dnd-kit/utilities";
import { gridCollisionDetection } from "./gridCollisionDetection";
import { useTranslation } from "react-i18next";
import { useTreeStore } from "@/features/tree/treeStore";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { hasSceneDeleteContent } from "@/features/tree/sceneDeleteConfirmation";
import {
  revealNotice,
  type RevealCount,
} from "@/features/tree/deleteRevealText";
import { useRevealCountRequest } from "./revealCountRequest";
import { useSceneCodexPinsStore } from "@/features/codex/sceneCodexPinsStore";
import { useEnsureCodexTypeColors } from "@/features/codex/useEnsureCodexTypeColors";
import type { SlotPanelProps } from "@/features/layout/layoutTypes";
import { BeatRowRevision } from "./beatRowRefresh";
import { useBeatRowReceiver } from "./beatRowReceiver";
import { useGridStore } from "./gridStore";
import { useGridDerivedData } from "./gridSelectors";
import { useGridCardVisibility } from "./useGridCardVisibility";
import { GridHeader } from "./GridHeader";
import { GridContainerOutline } from "./GridContainerOutline";
import { GridContainerSceneColumn } from "./GridContainerSceneColumn";
import { GridDisplayToolbar } from "./GridDisplayToolbar";
import { ManageLabelsDialog } from "@/features/labels/ManageLabelsDialog";
import { GridColumn } from "./GridColumn";
import { GridLooseColumn } from "./GridLooseColumn";
import { GridStatusBar } from "./GridStatusBar";
import { GridSelectionToolbar } from "./GridSelectionToolbar";
import { StructureTemplatePicker } from "./StructureTemplatePicker";
import { moveScenesToChapter } from "./bulkSceneOps";
import { recordMark } from "@/lib/perfLog";
import { useGridPanelLifecycle } from "./useGridPanelLifecycle";
import { useGridDragController } from "./useGridDragController";
import { GRID_DND_MEASURING } from "./gridDndMeasuring";

/**
 * Pin the DragOverlay's center to the pointer. The actual draggable element
 * for a column drag is the entire chapter column (≈ 320×600 px), but the
 * overlay we render is a small title pill. dnd-kit's default behavior anchors
 * the overlay to the active element's top-left, which leaves the pill far
 * from the cursor — visually disconnected. Snapping center-to-cursor keeps
 * the overlay under the pointer regardless of the active element's size.
 *
 * Inlined from `@dnd-kit/modifiers`'s snapCenterToCursor to avoid pulling in
 * the whole package for a single helper.
 */
const snapOverlayCenterToCursor: Modifier = ({
  activatorEvent,
  draggingNodeRect,
  transform,
}) => {
  if (!draggingNodeRect || !activatorEvent) return transform;
  const coords = getEventCoordinates(activatorEvent);
  if (!coords) return transform;
  return {
    ...transform,
    x:
      transform.x +
      (coords.x - draggingNodeRect.left) -
      draggingNodeRect.width / 2,
    y:
      transform.y +
      (coords.y - draggingNodeRect.top) -
      draggingNodeRect.height / 2,
  };
};

export function GridPanel({ isActive = true }: SlotPanelProps = {}) {
  const __perfStart = performance.now();
  const { t } = useTranslation();
  const projectId = useTreeStore((s) => s.projectId);
  const revision = useTreeStore((s) => s.hydratedWorkspaceOpenRevision);
  const isPresent = useIsPresent();
  // 表示中のパネルだけが、見えているカードの行を受ける（W10r-2）。
  useBeatRowReceiver(isActive && isPresent);
  const moveNode = useTreeStore((s) => s.moveNode);
  const nodes = useTreeStore((s) => s.nodes);
  const deleteNodes = useTreeStore((s) => s.deleteNodes);

  const containerId = useGridStore((s) => s.containerId);
  const display = useGridStore((s) => s.display);
  const filter = useGridStore((s) => s.filter);
  const searchQuery = useGridStore((s) => s.searchQuery);
  const setContainerId = useGridStore((s) => s.setContainerId);
  const loadForProject = useGridStore((s) => s.loadForProject);
  const clearSelection = useGridStore((s) => s.clearSelection);
  const selectAll = useGridStore((s) => s.selectAll);
  const selectedSceneIds = useGridStore((s) => s.selectedSceneIds);
  const pendingRevealSceneId = useGridStore((s) => s.pendingRevealSceneId);
  const createNode = useTreeStore((s) => s.createNode);

  async function addChapter() {
    await createNode({ nodeType: "folder", parentId: containerId });
  }

  useEnsureCodexTypeColors();

  const pinsByScene = useSceneCodexPinsStore((s) => s.pinsByScene);

  const {
    nodeById,
    chapters,
    looseScenes,
    orderedColumns,
    totalChapters,
    totalScenes,
    flatOrder,
    nestedFolderIds,
    orderedScenes,
    allDisplayedScenes,
  } = useGridDerivedData(containerId);

  const toolbarOpen = useGridStore((s) => s.toolbarOpen);
  const setToolbarOpen = useGridStore((s) => s.setToolbarOpen);

  const [manageLabelsOpen, setManageLabelsOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    ids: string[];
    reveal: RevealCount | null;
    projectId: string;
  } | null>(null);
  // 隠れた（別のパネルに切り替わった）か、作品が変わったら、確認を閉じる。
  // 確認が見えている間だけ、印を DOM に置く。
  const visibleConfirm =
    deleteConfirm && isActive && deleteConfirm.projectId === projectId
      ? deleteConfirm
      : null;
  useEffect(() => {
    if (deleteConfirm && visibleConfirm === null) setDeleteConfirm(null);
  }, [deleteConfirm, visibleConfirm]);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragController = useGridDragController({
    nodes,
    orderedScenes,
    flatOrder,
    containerId,
    selectedSceneIds,
    moveNode,
  });
  const {
    activeDragNode,
    activeDragIsMultiSelect,
    dropIndicator,
    columnDropIndicator,
    axisLockOffsets,
    columnAxisLockOffsets,
    axisLockActive,
    columnAxisLockActive,
  } = dragController;

  useGridPanelLifecycle({
    projectId,
    loadForProject,
    pendingRevealSceneId,
    nodes,
    flatOrder,
    setContainerId,
    clearSelection,
    selectAll,
    panelRef,
    deleteConfirmOpen: visibleConfirm !== null,
  });

  // Click outside: clear selection
  function handlePanelClick(e: React.MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    // If click landed directly on the panel background (not a card or button), clear selection
    if (
      target === panelRef.current ||
      (target.closest("[data-grid-scene-id]") === null &&
        !target.closest("button"))
    ) {
      clearSelection();
    }
  }

  // Bulk delete handler
  const countRequest = useRevealCountRequest();
  const handleDeleteScenes = useCallback(
    (ids: string[]) => {
      const { charCounts, nodePreviews } = useTreeStore.getState();
      const anyHasContent = ids.some((id) => {
        const n = nodeById.get(id);
        return (
          n &&
          hasSceneDeleteContent(
            charCounts[id] ?? n.charCount ?? 0,
            n.synopsis,
            nodePreviews[id]?.placed,
          )
        );
      });
      if (anyHasContent) {
        // 既存の確認を開く前に、開示場面の件数を数える。
        countRequest(ids, (counted) => {
          setDeleteConfirm({
            ids,
            reveal: counted.reveal,
            projectId: counted.projectId,
          });
        });
      } else {
        // 件数の確認はゲートで決める（件数 0 なら確認なし）。
        // 取りやめた時（確認のキャンセル）は選択を外さない。
        void deleteNodes(ids).then((done) => {
          if (done) clearSelection();
        });
      }
    },
    [nodeById, clearSelection, deleteNodes, countRequest],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor),
  );

  const visibility = useGridCardVisibility({
    scenes: allDisplayedScenes,
    searchQuery,
    filter,
    pinsByScene,
  });

  const __renderResult = (
    <DndContext
      sensors={sensors}
      collisionDetection={gridCollisionDetection}
      modifiers={[snapOverlayCenterToCursor]}
      // Virtual rows mount after drag start when the user scrolls. The live
      // registry must be remeasured or an initially off-screen row can never
      // become a drop target.
      measuring={GRID_DND_MEASURING}
      onDragStart={dragController.handleDragStart}
      onDragOver={dragController.handleDragOver}
      onDragEnd={dragController.handleDragEnd}
      onDragCancel={dragController.handleDragCancel}
    >
      <div
        ref={panelRef}
        className="relative flex h-full flex-col overflow-hidden"
        onClick={handlePanelClick}
      >
        <GridHeader
          containerId={containerId}
          projectId={projectId}
          chapterCount={totalChapters}
          nestedFolderIds={nestedFolderIds}
          onContainerChange={(id) => void setContainerId(projectId, id)}
          toolbarOpen={toolbarOpen}
          onToggleToolbar={() => setToolbarOpen(!toolbarOpen)}
          onManageLabels={() => setManageLabelsOpen(true)}
        />

        {toolbarOpen && <GridDisplayToolbar />}

        <GridContainerOutline containerId={containerId} />

        <ManageLabelsDialog
          open={manageLabelsOpen}
          onClose={() => setManageLabelsOpen(false)}
        />

        <div className="flex flex-1 gap-3 overflow-x-auto overflow-y-hidden p-4">
          {orderedColumns.map((entry) => {
            if (entry.kind === "chapter") {
              return (
                <GridColumn
                  key={entry.data.folder.id}
                  folder={entry.data.folder}
                  descendants={entry.data.descendants}
                  display={display}
                  visibility={visibility}
                  dropIndicator={dropIndicator}
                  columnDropIndicator={columnDropIndicator}
                  axisLockOffsets={axisLockOffsets}
                  columnAxisLockOffsetPx={columnAxisLockOffsets.get(
                    entry.data.folder.id,
                  )}
                  onRequestDeleteConfirm={handleDeleteScenes}
                  flatOrder={flatOrder}
                  pinnedItemId={activeDragNode?.id}
                />
              );
            }
            if (entry.kind === "container") {
              return (
                <GridContainerSceneColumn
                  key={`container-${entry.folder.id}`}
                  folder={entry.folder}
                  scenes={entry.scenes}
                  display={display}
                  chapters={chapters.map((ch) => ch.folder)}
                  visibility={visibility}
                  dropIndicator={dropIndicator}
                  columnDropIndicator={columnDropIndicator}
                  axisLockOffsets={axisLockOffsets}
                  onRequestDeleteConfirm={handleDeleteScenes}
                  flatOrder={flatOrder}
                  pinnedItemId={activeDragNode?.id}
                />
              );
            }
            return (
              <GridLooseColumn
                key="loose"
                containerId={containerId}
                scenes={entry.scenes}
                display={display}
                chapters={chapters.map((ch) => ch.folder)}
                visibility={visibility}
                dropIndicator={dropIndicator}
                columnDropIndicator={columnDropIndicator}
                axisLockOffsets={axisLockOffsets}
                onRequestDeleteConfirm={handleDeleteScenes}
                flatOrder={flatOrder}
                pinnedItemId={activeDragNode?.id}
              />
            );
          })}

          {chapters.length === 0 && looseScenes.length === 0 && (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
              <p className="text-sm text-muted-foreground">
                {t(
                  "grid.empty",
                  "章がありません。「章を追加」から始めましょう。",
                )}
              </p>
              <StructureTemplatePicker
                projectId={projectId}
                containerId={containerId}
              />
            </div>
          )}

          {(chapters.length > 0 || looseScenes.length > 0) && (
            <button
              type="button"
              onClick={() => void addChapter().catch(() => {})}
              className="flex shrink-0 items-center justify-center self-stretch min-h-[8rem] w-14 rounded-lg border border-dashed border-border bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent/30 hover:border-foreground/40 transition-colors font-mono text-[11px] tracking-widest"
              style={{ writingMode: "vertical-rl" }}
              title={t("grid.header.newChapter", "章を追加")}
            >
              ＋ {t("grid.header.newChapter", "章を追加")}
            </button>
          )}
        </div>

        <GridSelectionToolbar
          onMoveToChapter={(folderId) => {
            const ids = flatOrder.filter((id) => selectedSceneIds.has(id));
            if (ids.length === 0) return;
            clearSelection();
            void moveScenesToChapter(ids, folderId);
          }}
          onDelete={() => handleDeleteScenes(Array.from(selectedSceneIds))}
        />

        <GridStatusBar
          totalChapters={totalChapters}
          totalScenes={totalScenes}
          displayedScenes={allDisplayedScenes}
        />

        {visibleConfirm && (
          <div
            className="absolute inset-0 z-50 flex items-center justify-center bg-background/80"
            data-blocking-confirm="data-delete"
          >
            <div className="rounded-lg border border-border bg-popover p-4 shadow-xl w-72">
              <p className="text-sm font-medium mb-1">
                {t("scenes.deleteConfirmTitle", "削除の確認")}
              </p>
              <p className="text-xs text-muted-foreground mb-4">
                {t(
                  "scenes.deleteConfirmBody",
                  "{{count}}件のシーンに本文またはsynopsisがあります。削除してもよいですか？",
                  { count: visibleConfirm.ids.length },
                )}
                {revealNotice(visibleConfirm.reveal, t)
                  ? ` ${revealNotice(visibleConfirm.reveal, t)}`
                  : null}
              </p>
              <div className="flex gap-2 justify-end">
                <button
                  type="button"
                  className="rounded px-3 py-1 text-xs border border-border hover:bg-accent"
                  onClick={() => setDeleteConfirm(null)}
                >
                  {t("common.cancel", "キャンセル")}
                </button>
                <button
                  type="button"
                  className="rounded px-3 py-1 text-xs bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  onClick={() => {
                    const ids = visibleConfirm.ids;
                    setDeleteConfirm(null);
                    // 件数の行を見せた確認の確定。ゲートは通さない（確認は 1 回）。
                    // 削除できた時だけ選択を外す（失敗では選択を残す）。
                    void deleteNodes(ids, {
                      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
                      projectId: visibleConfirm.projectId,
                    }).then((done) => {
                      if (done) clearSelection();
                    });
                  }}
                >
                  {t("common.deleteConfirm", "削除する")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <DragOverlay dropAnimation={null}>
        {activeDragNode && (
          <div
            className={`relative flex flex-col rounded-md border-2 border-primary bg-card shadow-xl ring-2 ring-primary/30 ${display.compactCards ? "w-56" : "w-80"}`}
            style={{
              opacity: axisLockActive || columnAxisLockActive ? 0 : 0.92,
              pointerEvents:
                axisLockActive || columnAxisLockActive ? "none" : undefined,
            }}
          >
            <div className="flex items-center gap-1 border-b px-3 py-2">
              <span className="flex-1 truncate text-sm font-semibold">
                {activeDragNode.title}
              </span>
            </div>
            {activeDragNode.synopsis && (
              <p className="line-clamp-2 px-3 py-1.5 text-[11px] text-muted-foreground">
                {activeDragNode.synopsis}
              </p>
            )}
            {activeDragIsMultiSelect && (
              <div className="absolute -right-2 -top-2 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground">
                {selectedSceneIds.size}
              </div>
            )}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
  recordMark("gridPanel.render", performance.now() - __perfStart, __perfStart);
  return (
    <BeatRowRevision value={isActive && isPresent ? revision : null}>
      {__renderResult}
    </BeatRowRevision>
  );
}
