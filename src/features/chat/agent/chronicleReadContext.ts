import i18next from "@/lib/i18n";
import { useTreeStore } from "@/features/tree/treeStore";
import type { TreeNodeData } from "@/features/tree/treeStore";
import {
  listEventParticipantsForProject,
  listEventRelations,
  getProjectCalendar,
} from "@/features/chronicle/api";
import type { ChronicleStateReadContext } from "@/../electron/shared/readDomain/core/chronicleTools";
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
 * 年表のデータは、今までと同じ loader を arrow の中で呼んで取る：
 * cache（`chronicleToolCache.ts` の module singleton。バッチごとに破棄される）、`chronicle/api`、
 * 読む順の memo（nodes の参照で key する）。import の束縛は arrow の中で読むので、試験の
 * `vi.mock`（`@/features/chronicle/api`・`treeStore`・`phaseResolver`・
 * `./chronicleToolCache`）が今までどおり効く。
 *
 * この module は `@/db/client` を import しない（DB は、`chronicle/api` と `chronicleToolCache.ts` が自分の `db`
 * で共有の reader を呼んで読む）。UI 言語は `i18next.language === "en"` の完全一致だけが en
 * （`"en-US"` は ja）。Main の出所は未決（Q4）で、ここでは置かない。
 */
export function createLegacyChronicleReadContext(
  currentSceneId?: string | null,
): ChronicleStateReadContext {
  return {
    ...readContext(currentSceneId, () => i18next.language),
    // 未読込でも projectId は実在し得る default-project になる。
    isProjectHydrated: (tree) =>
      "hydratedProjectId" in tree && tree.hydratedProjectId === tree.projectId,
    pinStateRead(sceneId) {
      const language = i18next.language;
      return readContext(sceneId, () => language);
    },
  };
}

function readContext(
  currentSceneId: string | null | undefined,
  language: () => string,
): ChronicleStateReadContext {
  const getTreeState = () => {
    const state = useTreeStore.getState();
    return currentSceneId === undefined
      ? state
      : { ...state, activeSceneId: currentSceneId };
  };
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
    countTokens: (text) => countTokens(text),
    getUiLanguage: () => (language() === "en" ? "en" : "ja"),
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
