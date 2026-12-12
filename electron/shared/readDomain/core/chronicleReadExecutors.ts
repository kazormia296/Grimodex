import {
  CoreProjectRequiredError,
  type CoreChronicleReadContext,
  type CoreChronicleSearchContext,
  type CoreTreeState,
} from "../../mastraRead/ports.js";
import { requireCoreProjectId } from "./readContext.js";
import { searchEvents } from "./chronicleSearchTools.js";
import {
  getChronicleState,
  getCharacterTimeline,
  getEventDetail,
  listEvents,
} from "./chronicleTools.js";
import type { CoreReadExecutor } from "./toolResult.js";

/**
 * The chronicle read tools the shared core implements (Mastra migration MP-4b
 * PR-7a, group B6; `search_events` is `CHRONICLE_SEARCH_TOOL_NAMES` below). Their own names, own
 * context type and own factory, not part of `CORE_READ_TOOL_NAMES` and
 * `createReadExecutors`: these tools load through the chronicle loader port
 * (`CoreChronicleReadContext`) and need no database and no body reader, and a
 * module that builds their context must not have to import the renderer's `db`
 * client (DR-MP4-37). A caller that walks "every core tool" walks each table (three since PR-7b).
 */
export const CHRONICLE_READ_TOOL_NAMES = [
  "list_events",
  "get_event_detail",
  "get_character_timeline",
  "get_chronicle_state",
] as const;

export type ChronicleReadToolName = (typeof CHRONICLE_READ_TOOL_NAMES)[number];

/** @internal Main は turn 固定。renderer だけが追加の世代と可視性の入力を持つ。 */
export type ChronicleStateReadContext = CoreChronicleReadContext & {
  isProjectHydrated?(tree: CoreTreeState): boolean;
  readStateStamp?(): {
    tree: CoreTreeState;
    values: readonly unknown[];
    pin(sceneId: string | null): CoreChronicleReadContext["chronicle"];
  };
};

/**
 * Builds the executors over the ports of one caller. Making them reads nothing
 * from the ports: every read happens when a tool runs. Every executor throws
 * `CoreProjectRequiredError` when the tree state has no project, before it reads
 * anything (the renderer answers it with `No active project`).
 */
export function createChronicleReadExecutors(
  ctx: ChronicleStateReadContext,
): Readonly<Record<ChronicleReadToolName, CoreReadExecutor>> {
  const readStateStamp = () => {
    const stamp = ctx.readStateStamp?.();
    const tree = stamp?.tree ?? ctx.getTreeState();
    const extra = stamp?.values ?? [];
    const { projectId, activeSceneId, nodes } = tree;
    const language = ctx.getUiLanguage();
    return {
      tree,
      values: [projectId, activeSceneId, nodes, language, ...extra],
      pin: () => ({
        ...ctx,
        getTreeState: () => ({ projectId, activeSceneId, nodes }),
        getUiLanguage: () => language,
        chronicle: stamp?.pin(activeSceneId) ?? ctx.chronicle,
      }),
    };
  };
  const withExposure =
    (run: typeof getChronicleState): CoreReadExecutor =>
    async (params, _includeSourceBasis, includeExposure) => {
      if (!includeExposure) return run(ctx, params);
      const start = readStateStamp();
      const pinned = start.pin();
      const projectId = requireCoreProjectId(pinned);
      const { activeSceneId } = start.tree;
      const state = run === getChronicleState;
      const requested = state ? String(params["sceneId"] ?? "").trim() : "";
      const input = state ? { sceneId: requested } : { ...params };
      // 読みの前提を失ったら通常 port に戻し、後で復元されても記録を再開しない。
      const admitted = (tree = ctx.getTreeState()) =>
        tree.projectId === projectId &&
        tree.activeSceneId === activeSceneId &&
        (ctx.isProjectHydrated?.(tree) ?? true) &&
        (!requested ||
          tree.nodes.some(
            (n) =>
              n.id === requested &&
              n.nodeType === "scene" &&
              n.archivedAt == null,
          ));
      if (!admitted(start.tree)) return run(pinned, input);
      const { createCodexToolExposure } =
        await import("./codexToolExposure.js");
      const current = ctx.getTreeState();
      if (current.projectId !== projectId) throw new CoreProjectRequiredError();
      const { exposure, ...result } = await run(
        pinned,
        input,
        admitted(current) ? createCodexToolExposure() : undefined,
        admitted,
      );
      if (!exposure) return result;
      const end = readStateStamp();
      return start.values.every((value, i) => value === end.values[i])
        ? { ...result, exposure }
        : result;
    };
  return Object.freeze({
    list_events: withExposure(listEvents),
    get_event_detail: withExposure(getEventDetail),
    get_character_timeline: withExposure(getCharacterTimeline),
    get_chronicle_state: withExposure(getChronicleState),
  });
}

/**
 * `search_events` (PR-7b, DR-MP4-38): a third table, with its own context type
 * (`CoreChronicleSearchContext`, which carries the project, token counter and
 * dense read) and its own factory. The three tables (`CORE_READ_TOOL_NAMES`,
 * `CHRONICLE_READ_TOOL_NAMES` and this one) share no name. A caller that walks
 * "every core tool" walks all three.
 */
export const CHRONICLE_SEARCH_TOOL_NAMES = ["search_events"] as const;

export type ChronicleSearchToolName =
  (typeof CHRONICLE_SEARCH_TOOL_NAMES)[number];

/**
 * Builds the `search_events` executor over the ports of one caller. Making it
 * reads nothing from the ports. It throws `CoreProjectRequiredError` when the
 * tree state has no project, after an empty query was answered (the renderer's
 * order), and does not catch a failure of the dense read.
 */
export function createChronicleSearchExecutors(
  ctx: CoreChronicleSearchContext,
): Readonly<Record<ChronicleSearchToolName, CoreReadExecutor>> {
  return Object.freeze({
    search_events: (params) => searchEvents(ctx, params),
  });
}
