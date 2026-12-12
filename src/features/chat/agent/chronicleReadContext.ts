import i18next from "@/lib/i18n";
import { readScenePhase, useTreeStore } from "@/features/tree/treeStore";
import type { TreeNodeData } from "@/features/tree/treeStore";
import {
  listEventParticipantsForProject,
  listEventRelations,
  getProjectCalendar,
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
 * 記録時だけ開始時の Phase を可視性の両 port に渡す。DB・Phase store を直接 import せず、
 * 読む順は nodes の参照、年表の行はバッチ単位の既存 cache から得る。
 */
export function createLegacyChronicleReadContext(
  currentSceneId?: string | null,
): ChronicleStateReadContext {
  const getTreeState = (tree = useTreeStore.getState()) =>
    currentSceneId === undefined
      ? tree
      : { ...tree, activeSceneId: currentSceneId };
  return {
    ...readContext(currentSceneId),
    getTreeState,
    // 未読込でも projectId は実在し得る default-project になる。
    isProjectHydrated: (tree) =>
      "hydratedProjectId" in tree && tree.hydratedProjectId === tree.projectId,
    readStateStamp() {
      const tree = useTreeStore.getState();
      const phase = readScenePhase();
      return {
        tree: getTreeState(tree),
        // turn が固定した場面とは別に、画面側の移動も検出する。
        values: [
          tree.hydratedProjectId,
          tree.hydratedWorkspaceOpenRevision,
          tree.activeSceneId,
          i18next.language,
          ...Object.values(phase),
        ],
        pin: (sceneId) => readContext(sceneId, phase).chronicle,
      };
    },
  };
}

function readContext(
  currentSceneId: string | null | undefined,
  phase?: ReturnType<typeof readScenePhase>,
): Omit<ChronicleStateReadContext, "getTreeState"> {
  const visibilityInput = (projectId: string, entryIds: readonly string[]) => ({
    projectId,
    entryIds,
    ...(phase && { phase }),
    sceneId:
      currentSceneId === undefined
        ? useTreeStore.getState().activeSceneId
        : currentSceneId,
  });
  return {
    countTokens: (text) => countTokens(text),
    getUiLanguage: () => (i18next.language === "en" ? "en" : "ja"),
    chronicle: {
      getEvents: (projectId) => getSharedEvents(projectId),
      getSceneEvents: (projectId) => getSharedSceneEvents(projectId),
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
