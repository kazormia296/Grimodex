import {
  CHRONICLE_READ_TOOL_NAMES,
  createChronicleReadExecutors,
  type ChronicleReadToolName,
} from "@/../electron/shared/readDomain/core/chronicleReadExecutors";
import { CoreProjectRequiredError } from "@/../electron/shared/mastraRead/ports";
import {
  createLegacyChronicleReadContext,
  LEGACY_CHRONICLE_READ_CONTEXT,
} from "./chronicleReadContext";
import type { ChatToolRunContext } from "./chatTurnToolScope";
import type { AgentToolAuthorization, ToolResult } from "./agentTypes";
import type { EventRow } from "@/features/chronicle/api";
import { agentToolLoopOf, type AgentToolLoop } from "./toolTurnCache";

/**
 * renderer の年表 read tool 4 本の薄い層（MP-4b PR-7a、DR-MP4-37）。本体は共有 core
 * （`electron/shared/readDomain/core/chronicleTools.ts`）にあり、ここは renderer の ports
 * （`chronicleReadContext.ts`）を渡し、turn context の scene を固定する。project が無いときの core の
 * throw は従来の `No active project` の結果に戻す。
 */
type ToolReturn = Omit<ToolResult, "toolCallId">;

const CHRONICLE_EXECUTORS = createChronicleReadExecutors(
  LEGACY_CHRONICLE_READ_CONTEXT,
);

/**
 * project が無いときの結果の content（core は projectId を必須にして throw する）。
 * project の検査は引数の検査より先なので、順序は移す前のまま。毎回新しく作る
 * （呼び手が書き換えても次の結果に漏れない）。
 */
export const CHRONICLE_NO_PROJECT_CONTENT: Record<
  ChronicleReadToolName,
  () => unknown
> = {
  list_events: () => ({ events: [] }),
  get_event_detail: () => null,
  get_character_timeline: () => ({ events: [] }),
  get_chronicle_state: () => null,
};

function observeEvents(
  loop: AgentToolLoop,
  name: ChronicleReadToolName,
  events: readonly EventRow[],
  content: unknown,
) {
  if (!content) return;
  type Item = { id?: string; eventId?: string };
  const data = content as Item & {
    events?: Item[];
    recentEvents?: Item[];
    offpage?: Item[];
  };
  const items =
    name === "get_event_detail"
      ? [data]
      : name === "get_chronicle_state"
        ? [...(data.recentEvents ?? []), ...(data.offpage ?? [])]
        : (data.events ?? []);
  const key = name === "get_chronicle_state" ? "eventId" : "id";
  const versions = new Map(events.map((e) => [e.id, e.version]));
  const json = JSON.stringify(content);
  // 詳細は参加者の欄の終わりまで渡った時に、全部の欄を渡した扱いにする。
  let fullPrefix: string | undefined;
  if (name === "get_event_detail") {
    const participants = (content as { participants?: unknown }).participants;
    const field = `"participants":${JSON.stringify(participants)}`;
    const at = json.indexOf(field);
    if (at >= 0) fullPrefix = json.slice(0, at + field.length);
  }
  let offset = 0;
  for (const item of items) {
    const id = item[key];
    if (id === undefined) continue;
    const version = versions.get(id);
    if (version === undefined) continue;
    // 場面にも同じ id があり得るので、結果の順に出来事の行ごと位置を特定する。
    const row = JSON.stringify(item);
    const start = json.indexOf(row, offset);
    if (start < 0) continue;
    offset = start + row.length;
    const field = `"${key}":${JSON.stringify(id)}`;
    const end = start + row.indexOf(field) + field.length;
    // 一覧が返す欄をすべて持つ行だけを、一覧の読み直しとして数える。
    const listPrefix =
      name === "list_events" ? json.slice(0, offset) : undefined;
    loop.observe(id, version, json.slice(0, end), { listPrefix, fullPrefix });
  }
}

function chronicleReadExecutor(
  name: ChronicleReadToolName,
): (
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
) => Promise<ToolReturn> {
  return async (params, _requestId, _authorization, context) => {
    const currentSceneId =
      context?.currentSceneId !== undefined
        ? context.currentSceneId
        : context?.scope?.currentSceneId;
    const resultTokenCap = context?.resultTokenCap;
    const loop = agentToolLoopOf(params);
    let events: readonly EventRow[] = [];
    const onEvents = loop
      ? (rows: readonly EventRow[]) => {
          events = rows;
        }
      : undefined;
    const run =
      !loop && currentSceneId === undefined && resultTokenCap === undefined
        ? CHRONICLE_EXECUTORS[name]
        : createChronicleReadExecutors({
            ...createLegacyChronicleReadContext(currentSceneId, onEvents),
            resultTokenCap,
          })[name];
    try {
      const result: ToolReturn = await run(
        params,
        undefined,
        context?.includeSourceBasis,
      );
      if (loop && !result.error)
        observeEvents(loop, name, events, result.content);
      return result;
    } catch (e) {
      if (e instanceof CoreProjectRequiredError) {
        return {
          name,
          content: CHRONICLE_NO_PROJECT_CONTENT[name](),
          summary: "No active project",
          tokensUsed: 0,
        };
      }
      throw e;
    }
  };
}

/** 作中順イベント一覧（kind フィルタ可）。XPROJ=listEvents が project gate。 */
export const listEventsTool = chronicleReadExecutor("list_events");
/** 単一イベント詳細（参加者/紐づきシーン/因果）。XPROJ=project の events に在ること。 */
export const getEventDetailTool = chronicleReadExecutor("get_event_detail");
/** 人物の作中経歴（primary/participant で関与した出来事を作中順・各時点の年齢）。 */
export const getCharacterTimelineTool = chronicleReadExecutor(
  "get_character_timeline",
);
/** 現在(または指定)シーンの作中時刻における世界状態スナップショット（構造化JSON）。 */
export const getChronicleStateTool = chronicleReadExecutor(
  "get_chronicle_state",
);

export { CHRONICLE_READ_TOOL_NAMES };
