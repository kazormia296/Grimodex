import type {
  CoreChronicleReadContext,
  CoreChronicleSearchContext,
  CoreNativeReads,
  CoreReadDb,
  CoreTreeState,
  CoreUiLanguage,
} from "../../mastraRead/ports.js";
import {
  readCodexNames,
  readEventParticipantsForProject,
  readEventRelations,
  readEventsFailClosed,
  readProjectCalendar,
  readSceneEventsForProject,
} from "./chronicleReaders.js";
import { createMainCodexVisibilityPorts } from "./codexMainContext.js";
import {
  listHiddenCodexIds as listHiddenCodexIdsFromPorts,
  listHiddenCodexIdsWithEvidence,
} from "./codexVisibility.js";
import type { ChronicleReadInputs } from "./readInputsReader.js";
import { SharedLoader } from "./sharedLoader.js";

/**
 * The ports of the chronicle read tools for Electron main (Mastra migration
 * MP-4b PR-7a, DR-MP4-37). Each context has its own tree and visibility inputs.
 * Within a turn, only the events, scene-event bridges and Codex names are
 * shared until `clear()`. A Codex visibility decision is never cached.
 *
 * The events are read with every column and with `revealSceneId` checked (a row
 * that lost it is an error, never an event with no disclosure scene).
 * `listParticipants`, `listRelations` and `getCalendar` read every call, as the
 * renderer's do.
 *
 * The UI language has no default here: where Main takes it from is open (Q4),
 * so the caller has to pass it.
 */
export interface MainChronicleReadContextArgs {
  /** `createCoreReadDb(checkedClient)`. */
  readonly db: CoreReadDb;
  /** This call's inputs from `readChronicleReadInputs`. */
  readonly turn: ChronicleReadInputs;
  readonly countTokens: (text: string) => number;
  readonly getUiLanguage: () => CoreUiLanguage;
}

export interface MainChronicleReadContext {
  readonly ctx: CoreChronicleReadContext;
  /** Drops the loaded events, bridges and names (a load in flight does not come back into the slots). */
  clear(): void;
}

export function createMainChronicleReadContext(
  args: MainChronicleReadContextArgs,
  cache = createMainChronicleReadCache(args.db),
): MainChronicleReadContext {
  const { db, turn } = args;
  const { events, sceneEvents, codexNames } = cache;
  const treeState = turnTreeState(turn);
  const visibilityPorts = createMainCodexVisibilityPorts({
    db,
    inputs: turn.inputs,
  });
  const visibilityRequest = (
    projectId: string,
    entryIds: readonly string[],
  ) => ({
    projectId,
    entryIds,
    sceneId: turn.inputs.currentSceneId,
  });
  const ctx: CoreChronicleReadContext = {
    getTreeState: () => treeState,
    countTokens: args.countTokens,
    getUiLanguage: args.getUiLanguage,
    chronicle: {
      getEvents: (projectId) => events.get(projectId),
      getSceneEvents: (projectId) => sceneEvents.get(projectId),
      getCodexNames: async (projectId) =>
        (await codexNames.get(projectId)).names,
      getCodexNameRows: async (projectId) =>
        (await codexNames.get(projectId)).rows,
      listHiddenCodexIds: (projectId, ids) =>
        listHiddenCodexIdsFromPorts(
          visibilityPorts,
          visibilityRequest(projectId, ids),
        ),
      listHiddenCodexIdsWithEvidence: (projectId, ids) =>
        listHiddenCodexIdsWithEvidence(
          visibilityPorts,
          visibilityRequest(projectId, ids),
        ),
      getReadingOrder: () => turn.inputs.readingOrder,
      listParticipants: (projectId, eventIds) =>
        readEventParticipantsForProject(db, projectId, eventIds),
      listRelations: (projectId) => readEventRelations(db, projectId),
      getCalendar: (projectId) => readProjectCalendar(db, projectId),
    },
  };
  return { ctx, clear: cache.clear };
}

export function createMainChronicleReadCache(db: CoreReadDb) {
  const events = new SharedLoader((projectId) =>
    readEventsFailClosed(db, projectId),
  );
  const sceneEvents = new SharedLoader((projectId) =>
    readSceneEventsForProject(db, projectId),
  );
  const codexNames = new SharedLoader((projectId) =>
    readCodexNames(db, projectId),
  );
  return {
    events,
    sceneEvents,
    codexNames,
    clear: () => {
      events.clear();
      sceneEvents.clear();
      codexNames.clear();
    },
  };
}

/**
 * One fixed state, the same object each time: the nodes array keeps its
 * reference. `activeSceneId` is the turn's current scene, already null when it
 * is not a live scene of the project (`ReadInputs.currentSceneId`).
 */
function turnTreeState(turn: ChronicleReadInputs): CoreTreeState {
  return {
    projectId: turn.inputs.projectId,
    nodes: turn.nodes,
    activeSceneId: turn.inputs.currentSceneId,
  };
}

/** Main の検索 context。dense hit があるときだけ年表の出来事を読む。 */
export interface MainChronicleSearchContextArgs {
  /** `createCoreReadDb(checkedClient)`. */
  readonly db: CoreReadDb;
  /** This call's inputs from `readChronicleReadInputs`. */
  readonly turn: ChronicleReadInputs;
  readonly countTokens: (text: string) => number;
  /** Main's typed read (`createMainTypedReads(...)`): only the dense read of the events index is used. */
  readonly native: Pick<CoreNativeReads, "eventsSemantic">;
}

export function createMainChronicleSearchContext(
  args: MainChronicleSearchContextArgs,
): CoreChronicleSearchContext {
  const { db, turn } = args;
  const treeState = turnTreeState(turn);
  return {
    getTreeState: () => treeState,
    countTokens: args.countTokens,
    native: args.native,
    chronicle: {
      getEvents: (projectId) => readEventsFailClosed(db, projectId),
      getSceneEvents: (projectId) => readSceneEventsForProject(db, projectId),
      getCalendar: (projectId) => readProjectCalendar(db, projectId),
      getReadingOrder: () => turn.inputs.readingOrder,
    },
  };
}
