import type { M4ReadToolName } from "../shared/agentReadToolDefinitions.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { MastraAgentTurnStartRequest } from "../shared/mastraAgentTurnWire.js";
import type { CoreTokenizer } from "../shared/mastraRead/tokenizer.js";
import type {
  CoreCodexEntryContext,
  CoreReadContext,
  CoreTreeState,
} from "../shared/mastraRead/ports.js";
import { createCoreReadDb } from "../shared/readDomain/core/readDb.js";
import { createDbSceneBodyReader } from "../shared/readDomain/core/sceneBody.js";
import {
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
import { createMainTypedReads } from "./mastraRead/typed.js";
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

async function readTurnContext({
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
  const turnInputs = await readChronicleReadInputs(db, {
    projectId,
    currentSceneId,
  });
  const countTokens = (text: string): number => tokenizer.countTokens(text);
  const codexEntry = createMainCodexEntryContext({
    db,
    inputs: turnInputs.inputs,
    countTokens,
    extractPlainText,
  });
  return { db, turnInputs, countTokens, codexEntry };
}

export async function canResolveCodexEntry(
  options: TurnReadContext,
  id: string,
  turnEntry?: CoreCodexEntryContext,
) {
  const { codexEntry } = await readTurnContext(options);
  for (const ctx of [codexEntry, turnEntry]) {
    if (!ctx) continue;
    const { projectId, activeSceneId } = ctx.getTreeState();
    const hidden = await listHiddenCodexIds(ctx, {
      projectId,
      sceneId: activeSceneId,
      entryIds: [id],
    });
    if (hidden.has(id)) return false;
  }
  return true;
}

export async function createTurnReadBindings(
  options: TurnReadContext & {
    readonly request: M4TurnReadRequest;
    readonly toolDefinitions: readonly ReadToolDefinition[];
    /** loop の道具の結果の上限。年表の一覧が超える時の選び方に使う。 */
    readonly resultTokenCap: number;
  },
): Promise<{
  readonly bindings: MastraAgentToolBinding[];
  readonly codexEntry?: CoreCodexEntryContext;
  readonly clear: () => void;
}> {
  const { backend, identity, hooks, request, toolDefinitions, resultTokenCap } =
    options;
  const definitions = new Map(toolDefinitions.map((tool) => [tool.name, tool]));
  const { db, turnInputs, countTokens, codexEntry } =
    await readTurnContext(options);
  const native = createMainTypedReads({ backend, identity, ...hooks });
  const treeState: CoreTreeState = {
    projectId: turnInputs.inputs.projectId,
    nodes: turnInputs.nodes,
    activeSceneId: turnInputs.inputs.currentSceneId,
  };
  const readContext: CoreReadContext = {
    getDb: () => db,
    getTreeState: () => treeState,
    body: createDbSceneBodyReader(() => db),
    native,
    countTokens,
  };
  const chronicle = createMainChronicleReadContext({
    db,
    turn: turnInputs,
    countTokens,
    getUiLanguage: () => request.loop.language,
  });
  const executors: Readonly<Record<M4ReadToolName, CoreReadExecutor>> = {
    ...createReadExecutors(readContext, codexEntry),
    ...createCodexReadExecutors(
      createMainCodexReadContext({
        db,
        inputs: turnInputs.inputs,
        countTokens,
        native,
      }),
    ),
    ...createCodexEntryExecutors(codexEntry),
    ...createChronicleReadExecutors({ ...chronicle.ctx, resultTokenCap }),
    ...createChronicleSearchExecutors(
      createMainChronicleSearchContext({
        db,
        turn: turnInputs,
        countTokens,
        native,
      }),
    ),
  };
  const bindings = request.tools.map((name): MastraAgentToolBinding => {
    const definition = definitions.get(name);
    const execute = executors[name];
    if (!definition || !execute)
      throw new Error("MASTRA_AGENT_READ_TOOL_UNAVAILABLE");
    return {
      name,
      description: definition.description,
      readOnly: true,
      async execute(args, context) {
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
            };
          }
        }
        const result = await execute(
          args as Record<string, unknown>,
          context?.includeSourceBasis,
        );
        if (
          "error" in result &&
          result.error !== undefined &&
          result.error !== null
        ) {
          throw new Error(String(result.error));
        }
        return {
          text:
            result.content == null
              ? result.summary || "No result (not found)."
              : JSON.stringify(result.content)!,
          ...(result.sourceBasis ? { sourceBasis: result.sourceBasis } : {}),
          tokensUsed: result.tokensUsed,
          summary: result.summary,
        };
      },
    };
  });
  return {
    bindings,
    codexEntry: request.tools.includes("get_codex_entry")
      ? codexEntry
      : undefined,
    clear: chronicle.clear,
  };
}
