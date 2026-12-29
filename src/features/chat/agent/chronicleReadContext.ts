import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { readScenePhase, useTreeStore } from "@/features/tree/treeStore";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { listNodes } from "@/features/tree/api";
import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import {
  listEventParticipantsForProject,
  listEventRelations,
  getProjectCalendar,
  type EventRow,
} from "@/features/chronicle/api";
import type { ChronicleStateReadContext } from "@/../electron/shared/readDomain/core/chronicleReadExecutors";
import { countTokens } from "../contextBuilder";
import {
  getSharedEvents,
  getSharedSceneEvents,
  getSharedCodexNames,
  getSharedCodexNameRows,
  getSharedReadingOrder,
} from "./chronicleToolCache";

/**
 * renderer の年表 read tool 4 本の ports（MP-4b PR-7a、DR-MP4-37）。通常は getter が tree store の
 * live な値を返し、turn の tool context があれば scene だけ開始時の値に固定する。
 * 記録の有無で可視性の入力を変えない。DB・Phase store を直接 import せず、
 * 読む順は nodes の参照、年表の行はバッチ単位の既存 cache から得る。
 */
export function createLegacyChronicleReadContext(
  currentSceneId?: string | null,
  onEvents?: (events: readonly EventRow[]) => void,
): ChronicleStateReadContext {
  const getTreeState = (tree = useTreeStore.getState()) =>
    currentSceneId === undefined
      ? tree
      : { ...tree, activeSceneId: currentSceneId };
  const visibilityInput = (projectId: string, entryIds: readonly string[]) => ({
    projectId,
    entryIds,
    sceneId:
      currentSceneId === undefined
        ? useTreeStore.getState().activeSceneId
        : currentSceneId,
  });
  return {
    getTreeState,
    // 未読込でも projectId は実在し得る default-project になる。
    isProjectHydrated: (tree) =>
      "hydratedProjectId" in tree && tree.hydratedProjectId === tree.projectId,
    readStateStamp() {
      const tree = useTreeStore.getState();
      return {
        tree: getTreeState(tree),
        // turn が固定した場面とは別に、画面側の移動も検出する。
        values: [
          tree.hydratedProjectId,
          tree.hydratedWorkspaceOpenRevision,
          tree.activeSceneId,
          i18next.language,
          ...Object.values(readScenePhase()),
        ],
      };
    },
    listAuthorOrders: (projectId) =>
      invoke("narrative_author_order_list", {
        projectId,
        skipBrokenRows: true,
      }),
    countTokens: (text) => countTokens(text),
    getUiLanguage: () => (i18next.language === "en" ? "en" : "ja"),
    chronicle: {
      getEvents: onEvents
        ? async (projectId) => {
            const events = await getSharedEvents(projectId);
            onEvents(events);
            return events;
          }
        : (projectId) => getSharedEvents(projectId),
      getSceneEvents: (projectId) => getSharedSceneEvents(projectId),
      async listHiddenNoteIds(projectId) {
        const saved = await listNodes(projectId);
        return new Set(saved.filter(isNoteHiddenFromAi).map((node) => node.id));
      },
      getCodexNames: (projectId) => getSharedCodexNames(projectId),
      getCodexNameRows: (projectId) => getSharedCodexNameRows(projectId),
      listHiddenCodexIds: async (projectId, ids) => {
        const { listCodexIdsHiddenFromAi } =
          await import("@/features/codex/context/codexHiddenFromAi");
        return listCodexIdsHiddenFromAi(visibilityInput(projectId, ids));
      },
      listHiddenCodexIdsWithEvidence: async (projectId, ids) => {
        const { listCodexIdsHiddenFromAiWithEvidence } =
          await import("@/features/codex/context/codexHiddenFromAi");
        return listCodexIdsHiddenFromAiWithEvidence(
          visibilityInput(projectId, ids),
        );
      },
      // core は getTreeState().nodes の参照をそのまま渡す（memo が外れない）。
      getReadingOrder: (nodes) =>
        getSharedReadingOrder(nodes as TreeNodeData[]),
      // 引数の個数も今までどおり（全件のときは projectId だけで呼ぶ）。
      listParticipants: (projectId, eventIds) =>
        eventIds === undefined
          ? listEventParticipantsForProject(projectId)
          : listEventParticipantsForProject(projectId, eventIds),
      listRelations: (projectId) => listEventRelations(projectId),
      getCalendar: (projectId) => getProjectCalendar(projectId),
    },
  };
}

export const LEGACY_CHRONICLE_READ_CONTEXT = createLegacyChronicleReadContext();
