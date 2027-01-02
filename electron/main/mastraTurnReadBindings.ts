import {
  M4_READ_TOOL_NAMES,
  type M4ReadToolName,
} from "../shared/agentReadToolDefinitions.js";
import {
  observeEventReads,
  type AgentToolLoop,
  type EventVersionRow,
} from "../shared/agentEventReads.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import type { CoreTokenizer } from "../shared/mastraRead/tokenizer.js";
import type { CoreCodexEntryContext } from "../shared/mastraRead/ports.js";
import { readAiVisibleForeshadowIds } from "../shared/readDomain/core/foreshadowTools.js";
import { createCoreReadDb } from "../shared/readDomain/core/readDb.js";
import { createDbSceneBodyReader } from "../shared/readDomain/core/sceneBody.js";
import {
  createMainChronicleReadCache,
  createMainChronicleReadContext,
  createMainChronicleSearchContext,
} from "../shared/readDomain/core/chronicleMainContext.js";
import {
  createMainCodexEntryContext,
  createMainCodexReadContext,
} from "../shared/readDomain/core/codexMainContext.js";
import {
  createChronicleReadExecutors,
  createChronicleSearchExecutors,
} from "../shared/readDomain/core/chronicleReadExecutors.js";
import { createCodexEntryExecutors } from "../shared/readDomain/core/codexEntryExecutors.js";
import { listHiddenCodexIds } from "../shared/readDomain/core/codexVisibility.js";
import { createCodexReadExecutors } from "../shared/readDomain/core/codexReadExecutors.js";
import { readChronicleReadInputs } from "../shared/readDomain/core/readInputsReader.js";
import { createReadExecutors } from "../shared/readDomain/core/readExecutors.js";
import {
  ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
  alreadyInjectedCodexEntryContent,
} from "../shared/readDomain/features/codex/alreadyInjectedEntry.js";
import { extractPlainText } from "../shared/readDomain/features/codex/prosemirrorTextExtractor.js";
import type { CoreReadExecutor } from "../shared/readDomain/core/toolResult.js";
import type { MastraAgentToolBinding } from "./mastra/agentRuntime.js";
import { createMainReadDb } from "./mastraRead/db.js";
import {
  createMainTypedReads,
  readMainAuthorOrders,
} from "./mastraRead/typed.js";
import type { MainReadHooks } from "./mastraRead/nativeCall.js";
import type { MainIssuedCallerIdentity } from "./profileEgress.js";

interface ReadToolDefinition {
  readonly name: string;
  readonly description: string;
}

type M4TurnReadRequest = Omit<MastraAgentTurnStartRequest, "tools"> & {
  readonly tools: readonly M4ReadToolName[];
};

interface TurnReadContext {
  readonly backend: NapiBackendLike;
  readonly identity: MainIssuedCallerIdentity;
  readonly hooks: MainReadHooks;
  readonly projectId: string;
  readonly currentSceneId: string | null;
  readonly tokenizer: CoreTokenizer;
}

function createTurnReader({
  backend,
  identity,
  hooks,
  projectId,
  currentSceneId,
  tokenizer,
}: TurnReadContext) {
  const db = createCoreReadDb(
    createMainReadDb({ backend, identity, ...hooks }),
  );
  const countTokens = (text: string): number => tokenizer.countTokens(text);
  async function readContext() {
    const turn = await readChronicleReadInputs(db, {
      projectId,
      currentSceneId,
    });
    const codexEntry = createMainCodexEntryContext({
      db,
      inputs: turn.inputs,
      countTokens,
      extractPlainText,
    });
    return { turn, codexEntry };
  }
  return { db, countTokens, readContext };
}

export async function canResolveForeshadow(
  options: TurnReadContext,
  id: string,
) {
  const { db } = createTurnReader(options);
  return (await readAiVisibleForeshadowIds(db, options.projectId, id)).has(id);
}

/** 全部の ID が作品に在り、AI に隠していない時だけ true。 */
export async function canResolveCodexEntries(
  options: TurnReadContext,
  ids: readonly string[],
  turnEntry?: CoreCodexEntryContext,
) {
  const { codexEntry } = await createTurnReader(options).readContext();
  for (const ctx of [codexEntry, turnEntry]) {
    if (!ctx) continue;
    const { projectId, activeSceneId } = ctx.getTreeState();
    const hidden = await listHiddenCodexIds(ctx, {
      projectId,
      sceneId: activeSceneId,
      entryIds: ids,
    });
    if (ids.some((id) => hidden.has(id))) return false;
  }
  return true;
}

export async function createTurnReadBindings(
  options: TurnReadContext & {
    readonly request: M4TurnReadRequest;
    readonly toolDefinitions: readonly ReadToolDefinition[];
    /** loop の道具の結果の上限。年表の一覧が超える時の選び方に使う。 */
    readonly resultTokenCap: number;
    /** AI に渡した出来事の版の記録。 */
    readonly eventReads: Pick<AgentToolLoop, "observe" | "deliver">;
  },
): Promise<{
  readonly bindings: MastraAgentToolBinding[];
  readonly codexEntry?: CoreCodexEntryContext;
  readonly clear: () => void;
}> {
  const {
    backend,
    identity,
    hooks,
    request,
    toolDefinitions,
    resultTokenCap,
    eventReads,
  } = options;
  const definitions = new Map(toolDefinitions.map((tool) => [tool.name, tool]));
  const { db, countTokens, readContext } = createTurnReader(options);
  // 更新前の二重照合にだけ開始時の記録を残す。
  const { codexEntry: turnEntry } = await readContext();
  const native = createMainTypedReads({ backend, identity, ...hooks });
  const body = createDbSceneBodyReader(() => db);
  const cache = createMainChronicleReadCache(db);

  async function readExecutor(
    name: M4ReadToolName,
    onEvents: (events: readonly EventVersionRow[]) => void,
  ) {
    // 並行する呼出しの途中で、別の呼出しの木や Phase 判定に切り替わらないようにする。
    const { turn, codexEntry } = await readContext();
    const { ctx } = createMainChronicleReadContext(
      { db, turn, countTokens, getUiLanguage: () => request.loop.language },
      cache,
    );
    const chronicle = {
      ...ctx.chronicle,
      getEvents: async (projectId: string) => {
        const events = await ctx.chronicle.getEvents(projectId);
        onEvents(events);
        return events;
      },
    };
    const visibleCodexNames: CoreCodexEntryContext["visibleCodexNames"] =
      async (projectId, ids) => {
        try {
          const rows = await ctx.chronicle.getCodexNameRows(projectId);
          const hidden = await listHiddenCodexIds(codexEntry, {
            projectId,
            entryIds: ids,
            sceneId: turn.inputs.currentSceneId,
          });
          const requested = new Set(ids);
          const names = new Map<string, string>();
          for (const { id, name } of rows) {
            if (requested.has(id) && !hidden.has(id)) names.set(id, name);
          }
          return names;
        } catch {
          return new Map();
        }
      };
    const executors: Readonly<Record<M4ReadToolName, CoreReadExecutor>> = {
      ...createReadExecutors({
        visibleCodexNames,
        getDb: () => db,
        getTreeState: ctx.getTreeState,
        body,
        native,
        countTokens,
      }),
      ...createCodexReadExecutors(
        createMainCodexReadContext({
          db,
          inputs: turn.inputs,
          countTokens,
          native,
        }),
      ),
      ...createCodexEntryExecutors({ ...codexEntry, visibleCodexNames }),
      ...createChronicleReadExecutors({
        ...ctx,
        chronicle,
        resultTokenCap,
        listAuthorOrders: (projectId) =>
          readMainAuthorOrders(backend, hooks, projectId),
      }),
      ...createChronicleSearchExecutors(
        createMainChronicleSearchContext({ db, turn, countTokens, native }),
      ),
    };
    return executors[name];
  }

  const bindings = request.tools.map((name): MastraAgentToolBinding => {
    const definition = definitions.get(name);
    if (!definition || !M4_READ_TOOL_NAMES.includes(name))
      throw new Error("MASTRA_AGENT_READ_TOOL_UNAVAILABLE");
    return {
      name,
      description: definition.description,
      readOnly: true,
      async execute(args, context) {
        let events: readonly EventVersionRow[] = [];
        const execute = await readExecutor(name, (rows) => {
          events = rows;
        });
        if (
          name === "get_codex_entry" &&
          typeof args === "object" &&
          args !== null &&
          !Array.isArray(args)
        ) {
          const id = String((args as Record<string, unknown>)["id"] ?? "");
          if (id && request.fullyInjectedIds.includes(id)) {
            const content = alreadyInjectedCodexEntryContent(id);
            const text = JSON.stringify(content);
            return {
              text,
              tokensUsed: countTokens(text),
              summary: ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
              ...(context.includeSourceBasis ? { exposure: [] } : {}),
            };
          }
        }
        const result = await execute(
          args as Record<string, unknown>,
          context?.includeSourceBasis,
          context?.includeSourceBasis,
        );
        if (
          "error" in result &&
          result.error !== undefined &&
          result.error !== null
        ) {
          throw new Error(String(result.error));
        }
        const readsEvents = events.length > 0;
        if (readsEvents)
          observeEventReads(eventReads, name, events, result.content);
        return {
          text:
            result.content == null
              ? result.summary || "No result (not found)."
              : JSON.stringify(result.content)!,
          ...(result.sourceBasis ? { sourceBasis: result.sourceBasis } : {}),
          ...(result.exposure ? { exposure: result.exposure } : {}),
          tokensUsed: result.tokensUsed,
          summary: result.summary,
          ...(readsEvents
            ? { onDelivered: (content: string) => eventReads.deliver(content) }
            : {}),
        };
      },
    };
  });
  return {
    bindings,
    codexEntry: request.tools.includes("get_codex_entry")
      ? turnEntry
      : undefined,
    clear: cache.clear,
  };
}
