import type {
  ChronicleCodexNameRow,
  CoreChronicleReadContext,
  CoreTreeState,
} from "../../mastraRead/ports.js";
import {
  collectChronicleCandidateCodexIds,
  dropHiddenCodexFromChronicleInput,
} from "../features/chronicle/chronicleHiddenCodex.js";
import {
  deriveChronicleSnapshotWithRefs,
  pickSnapshotCharacters,
} from "../features/chronicle/chronicleSnapshot.js";
import { chronicleRevealMarks } from "../features/chronicle/chronicleRevealMark.js";
import {
  calendarFromRow,
  formatChronicleDate,
  type ChronicleCalendar,
  type DateLang,
} from "../features/chronicle/chronicleTime.js";
import { resolveSnapshotSceneAnchor } from "../features/chronicle/chronicleAnchorByDate.js";
import {
  effectiveEventPrecision,
  eventSpan,
} from "../features/chronicle/chronicleSpan.js";
import { sortChronicleEvents } from "../features/chronicle/chronicleOrder.js";
import type {
  EventRow,
  ParticipantRow,
} from "../features/chronicle/eventRows.js";
import { CHRONICLE_AUTHOR_ORDERS_FOR_AI } from "./chronicleAuthorOrderFlag.js";
import { projectAuthorOrders } from "./chronicleAuthorOrders.js";
import { fitChronicleList, fitChronicleResult } from "./chronicleListBudget.js";
import {
  chronicleToolScene,
  readChronicleSceneView,
} from "./chronicleToolScene.js";
import { requireCoreProjectId } from "./readContext.js";
import { isNoteHiddenFromAi } from "../features/codex/context/codexVisibilityPolicy.js";
import type { createCodexToolExposure } from "./codexToolExposure.js";
import type { CoreToolResult } from "./toolResult.js";

/**
 * The chronicle tools of the shared core (Mastra migration MP-4b, PR-7a, group
 * B6): `list_events`, `get_event_detail`, `get_character_timeline` and
 * `get_chronicle_state`. The renderer migration fixed their read order,
 * tree-state reads, strings, and result key order. CSR/1 removes the event-
 * secrecy reads and checks Codex visibility before producing each result.
 *
 * Every tool checks the project first (`requireCoreProjectId`, before it
 * reads anything) and its arguments after it: the renderer answered `No active
 * project` before `eventId is required`, and the order is kept. That is the
 * reverse of the foreshadow and search tools (DR-MP4-32c) and is recorded in
 * DR-MP4-37. The renderer's thin layer turns the empty-project throw back into
 * its `No active project` result.
 *
 * Every event is readable. The Codex port removes entries hidden at the
 * context's current scene. The model's `sceneId` argument selects the
 * `get_chronicle_state` anchor; it does not affect the hidden-Codex check.
 */

/**
 * 出来事の day 番号を暦整形した文字列（pull ツールの絶対日付）。暦なし・粒度 none・
 * 日付欠落は null。push（相対時間）と違い pull はトークン圧が低いので粒度フルで出す。
 */
function fmtEventDate(
  cal: ChronicleCalendar | null,
  day: number | null,
  minute: number | null,
  granularity: string,
  lang: DateLang,
): string | null {
  if (!cal) return null;
  return formatChronicleDate(day, minute, granularity, cal, lang) || null;
}

function result(
  ctx: CoreChronicleReadContext,
  name: string,
  content: object,
  summary: string,
  orders: ReturnType<typeof projectAuthorOrders> | undefined,
): CoreToolResult {
  const fitted = fitChronicleResult(
    content,
    orders,
    ctx.resultTokenCap,
    ctx.countTokens,
  );
  return {
    name,
    content: fitted.content,
    summary,
    tokensUsed: fitted.tokensUsed,
  };
}

type Exposure = ReturnType<typeof createCodexToolExposure>;

async function readNames(
  ctx: CoreChronicleReadContext,
  projectId: string,
  exposure?: Exposure,
) {
  if (!exposure) return { names: await ctx.chronicle.getCodexNames(projectId) };
  const rows = await ctx.chronicle.getCodexNameRows(projectId);
  return { names: new Map(rows.map(({ id, name }) => [id, name])), rows };
}

async function readVisibility(
  ctx: CoreChronicleReadContext,
  projectId: string,
  ids: readonly string[],
  nameRows: readonly ChronicleCodexNameRow[] | undefined,
  exposure?: Exposure,
) {
  if (!ids.length) {
    return { hidden: new Set<string>(), finishExposure: exposure?.finish };
  }
  if (!exposure) {
    return { hidden: await ctx.chronicle.listHiddenCodexIds(projectId, ids) };
  }
  // 名前を表示した版が、後の可視性 SELECT の版に置き換わらないよう先に記録する。
  const candidates = new Set(ids);
  exposure.read(nameRows?.filter(({ id }) => candidates.has(id)) ?? []);
  const { hidden, evidence } =
    await ctx.chronicle.listHiddenCodexIdsWithEvidence(projectId, ids);
  if (!evidence) return { hidden };
  // 名前の行がなかった ID は、ID だけを出す場合に限り可視性 SELECT の版を使う。
  exposure.read(evidence.rows);
  return {
    hidden,
    finishExposure: (exposedIds: readonly string[]) => {
      const texts = new Map<
        string,
        NonNullable<ReturnType<typeof evidence.texts.get>>
      >();
      for (const id of exposedIds) {
        const text = evidence.texts.get(id);
        if (!text) return;
        texts.set(id, text);
      }
      exposure.visible(texts, evidence.phases);
      return exposure.finish();
    },
  };
}

async function readToolVisibility(
  ctx: CoreChronicleReadContext,
  projectId: string,
  ids: readonly string[],
  rows: readonly ChronicleCodexNameRow[] | undefined,
  exposure: Exposure | undefined,
  events: EventRow[],
  allParticipants?: ParticipantRow[],
  endpointFields?: (event: EventRow) => Record<string, unknown>,
) {
  if (!CHRONICLE_AUTHOR_ORDERS_FOR_AI || !ctx.listAuthorOrders) {
    return {
      ...(await readVisibility(ctx, projectId, ids, rows, exposure)),
      ordersFor: undefined,
      orderExposureIds: new Set<string>(),
    };
  }
  const participants =
    allParticipants ?? (await ctx.chronicle.listParticipants(projectId));
  const orders = await ctx.listAuthorOrders(projectId);
  const candidates = collectChronicleCandidateCodexIds({
    events,
    participants,
    codexNames: new Map(),
    mentionedCodexIds: ids,
  });
  const visibility = await readVisibility(
    ctx,
    projectId,
    candidates,
    rows,
    exposure,
  );
  const tree = ctx.getTreeState();
  if (tree.projectId !== projectId)
    throw new Error("Chronicle project changed");
  // 軸は登録と同じ時点のものを使い、別途読んだ場面の結び付きで補わない。
  const orderExposureIds = new Set<string>();
  const ordersFor = () =>
    projectAuthorOrders(
      orders,
      projectId,
      events,
      participants,
      visibility.hidden,
      tree.nodes,
      ctx.chronicle.getReadingOrder(tree.nodes),
      endpointFields,
      (event) => {
        if (event.primaryCodexId != null)
          orderExposureIds.add(event.primaryCodexId);
        if (event.locationCodexId != null)
          orderExposureIds.add(event.locationCodexId);
        for (const participant of participants)
          if (participant.eventId === event.id)
            orderExposureIds.add(participant.codexEntryId);
      },
    );
  return { ...visibility, ordersFor, orderExposureIds };
}

/** 作中順イベント一覧（kind フィルタ可）。XPROJ=events の reader が project gate。 */
export async function listEvents(
  ctx: CoreChronicleReadContext,
  params: Record<string, unknown>,
  exposure?: Exposure,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const kind = String(params["kind"] ?? "").trim();
  const events = await ctx.chronicle.getEvents(projectId);
  const { names, rows } = await readNames(ctx, projectId, exposure);
  const calendarRow = await ctx.chronicle.getCalendar(projectId);
  const sceneEvents = await ctx.chronicle.getSceneEvents(projectId);
  const calendar = calendarRow ? calendarFromRow(calendarRow) : null;
  const lang: DateLang = ctx.getUiLanguage();
  const filtered =
    kind === "birth" || kind === "death" || kind === "generic"
      ? events.filter((e) => e.kind === kind)
      : events;
  const view = readChronicleSceneView(ctx);
  const { currentScene, markOf } = chronicleToolScene(
    view,
    { events, sceneEvents, calendar },
    lang,
  );
  const revealOf = chronicleRevealMarks(events, () => view);
  const ids = [
    ...new Set(
      filtered.flatMap((e) =>
        e.primaryCodexId != null ? [e.primaryCodexId] : [],
      ),
    ),
  ];
  const { hidden, finishExposure, ordersFor, orderExposureIds } =
    await readToolVisibility(
      ctx,
      projectId,
      ids,
      rows,
      exposure,
      events,
      undefined,
      (event) => ({ position: markOf(event).position, ...revealOf(event.id) }),
    );
  const { content, tokensUsed } = fitChronicleList(
    { currentScene },
    sortChronicleEvents(filtered, calendar).map((e) => {
      const { position, relation } = markOf(e);
      return {
        marker: position,
        relation,
        dated: eventSpan(e, calendar) !== null,
        row: {
          id: e.id,
          title: e.title,
          kind: e.kind,
          ordinal: e.ordinal,
          startTime: e.startTime,
          startDate: fmtEventDate(
            calendar,
            e.startTime,
            e.startMinute,
            e.startGranularity,
            lang,
          ),
          primaryCharacter:
            e.primaryCodexId != null && !hidden.has(e.primaryCodexId)
              ? (names.get(e.primaryCodexId) ?? null)
              : null,
          precision: effectiveEventPrecision(e),
          position,
          ...revealOf(e.id),
        },
      };
    }),
    ctx.resultTokenCap,
    ctx.countTokens,
    ordersFor?.(),
  );
  const primaryByEvent =
    finishExposure && new Map(filtered.map((e) => [e.id, e.primaryCodexId]));
  return {
    name: "list_events",
    content,
    // 画面の履歴の件数は、省く前の数のまま（省いた件数は content の omitted にある）。
    summary: `${filtered.length} events`,
    tokensUsed,
    ...finishExposure?.([
      ...content.events.flatMap((row) => {
        const id = primaryByEvent?.get(row.id);
        return row.primaryCharacter !== null && id != null ? [id] : [];
      }),
      ...orderExposureIds,
    ]),
  };
}

/** 単一イベント詳細（参加者/紐づきシーン/因果）。XPROJ=project の events に在ること。 */
export async function getEventDetail(
  ctx: CoreChronicleReadContext,
  params: Record<string, unknown>,
  exposure?: Exposure,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const eventId = String(params["eventId"] ?? "").trim();
  if (!eventId)
    return {
      name: "get_event_detail",
      content: null,
      summary: "eventId is required",
      tokensUsed: 0,
    };

  const events = await ctx.chronicle.getEvents(projectId);
  const ev = events.find((e) => e.id === eventId);
  if (!ev)
    return {
      name: "get_event_detail",
      content: null,
      summary: "Event not found",
      tokensUsed: 0,
    };

  const [
    { names, rows },
    allParticipants,
    allSceneEvents,
    allRelations,
    calendarRow,
  ] = await Promise.all([
    readNames(ctx, projectId, exposure),
    CHRONICLE_AUTHOR_ORDERS_FOR_AI && ctx.listAuthorOrders
      ? ctx.chronicle.listParticipants(projectId)
      : ctx.chronicle.listParticipants(projectId, [eventId]),
    ctx.chronicle.getSceneEvents(projectId),
    ctx.chronicle.listRelations(projectId),
    ctx.chronicle.getCalendar(projectId),
  ]);
  const participants = allParticipants.filter((p) => p.eventId === eventId);
  const ids = [
    ...new Set(
      [
        ev.primaryCodexId,
        ev.locationCodexId,
        ...participants.map((p) => p.codexEntryId),
      ].filter((id): id is string => id != null),
    ),
  ];
  const calendar = calendarRow ? calendarFromRow(calendarRow) : null;
  const lang: DateLang = ctx.getUiLanguage();
  const view = readChronicleSceneView(ctx);
  const { positionOf } = chronicleToolScene(
    view,
    { events, sceneEvents: allSceneEvents, calendar },
    lang,
  );
  const revealOf = chronicleRevealMarks(events, () => view);
  const { hidden, finishExposure, ordersFor, orderExposureIds } =
    await readToolVisibility(
      ctx,
      projectId,
      ids,
      rows,
      exposure,
      events,
      allParticipants,
      (event) => ({ position: positionOf(event), ...revealOf(event.id) }),
    );
  const titleByEvent = new Map(events.map((e) => [e.id, e.title] as const));
  const nodes = new Map(view.nodes.map((n) => [n.id, n]));
  let sceneLinks = allSceneEvents.filter((s) => {
    const node = nodes.get(s.sceneId);
    return s.eventId === eventId && (!node || !isNoteHiddenFromAi(node));
  });
  if (
    ctx.chronicle.listHiddenNoteIds &&
    sceneLinks.some((s) => nodes.get(s.sceneId)?.nodeType === "note")
  ) {
    const excluded = await ctx.chronicle.listHiddenNoteIds(projectId);
    sceneLinks = sceneLinks.filter((s) => !excluded.has(s.sceneId));
  }
  const { currentScene } = chronicleToolScene(
    view,
    { events, sceneEvents: allSceneEvents, calendar },
    lang,
  );

  const content = {
    id: ev.id,
    title: ev.title,
    note: ev.note,
    kind: ev.kind,
    ordinal: ev.ordinal,
    startTime: ev.startTime,
    endTime: ev.endTime,
    startMinute: ev.startMinute,
    endMinute: ev.endMinute,
    startGranularity: ev.startGranularity,
    endGranularity: ev.endGranularity,
    // 暦整形済みの絶対日付（暦なし/粒度 none は null）。start/end 両端。
    startDate: fmtEventDate(
      calendar,
      ev.startTime,
      ev.startMinute,
      ev.startGranularity,
      lang,
    ),
    endDate: fmtEventDate(
      calendar,
      ev.endTime,
      ev.endMinute,
      ev.endGranularity,
      lang,
    ),
    precision: effectiveEventPrecision(ev),
    position: positionOf(ev),
    primaryCharacter:
      ev.primaryCodexId != null && !hidden.has(ev.primaryCodexId)
        ? (names.get(ev.primaryCodexId) ?? null)
        : null,
    location:
      ev.locationCodexId != null && !hidden.has(ev.locationCodexId)
        ? (names.get(ev.locationCodexId) ?? null)
        : null,
    participants: participants
      .filter((p) => !hidden.has(p.codexEntryId))
      .map((p) => ({
        codexId: p.codexEntryId,
        name: names.get(p.codexEntryId) ?? null,
        role: p.role,
      })),
    scenes: sceneLinks.map((s) => ({
      sceneId: s.sceneId,
      title: nodes.get(s.sceneId)?.title ?? null,
    })),
    relations: allRelations
      .filter((r) => r.causeId === eventId || r.effectId === eventId)
      .map((r) => ({
        cause: titleByEvent.get(r.causeId) ?? null,
        effect: titleByEvent.get(r.effectId) ?? null,
      })),
    ...revealOf(ev.id),
    currentScene,
  };
  return {
    ...result(
      ctx,
      "get_event_detail",
      content,
      `Event '${ev.title}'`,
      ordersFor?.(),
    ),
    ...finishExposure?.([
      ...(content.primaryCharacter !== null && ev.primaryCodexId != null
        ? [ev.primaryCodexId]
        : []),
      ...(content.location !== null && ev.locationCodexId != null
        ? [ev.locationCodexId]
        : []),
      ...content.participants.map((p) => p.codexId),
      ...orderExposureIds,
    ]),
  };
}

/** 人物の作中経歴（primary/participant で関与した出来事を日時順・各時点の年齢）。 */
export async function getCharacterTimeline(
  ctx: CoreChronicleReadContext,
  params: Record<string, unknown>,
  exposure?: Exposure,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const codexId = String(params["codexId"] ?? "").trim();
  if (!codexId)
    return {
      name: "get_character_timeline",
      content: { events: [] },
      summary: "codexId is required",
      tokensUsed: 0,
    };

  const [events, participants, calendarRow, { names, rows }] =
    await Promise.all([
      ctx.chronicle.getEvents(projectId),
      ctx.chronicle.listParticipants(projectId),
      ctx.chronicle.getCalendar(projectId),
      readNames(ctx, projectId, exposure),
    ]);
  const calendar = calendarRow ? calendarFromRow(calendarRow) : null;
  const sceneEvents = await ctx.chronicle.getSceneEvents(projectId);
  const participantEventIds = new Set(
    participants
      .filter((p) => p.codexEntryId === codexId)
      .map((p) => p.eventId),
  );
  const involved = events.filter(
    (e) => e.primaryCodexId === codexId || participantEventIds.has(e.id),
  );
  const view = readChronicleSceneView(ctx);
  const { currentScene, markOf } = chronicleToolScene(
    view,
    { events, sceneEvents, calendar },
    ctx.getUiLanguage(),
  );
  const revealOf = chronicleRevealMarks(events, () => view);
  const { hidden, finishExposure, ordersFor, orderExposureIds } =
    await readToolVisibility(
      ctx,
      projectId,
      [codexId],
      rows,
      exposure,
      events,
      participants,
      (event) => ({ position: markOf(event).position, ...revealOf(event.id) }),
    );
  if (hidden.has(codexId))
    return {
      name: "get_character_timeline",
      content: null,
      summary: "Character not found",
      tokensUsed: 0,
      ...finishExposure?.([]),
    };
  // 誕生時刻（年齢算出基準）。出来事はすべて対象。
  let birthTime: number | null = null;
  for (const e of events)
    if (
      e.primaryCodexId === codexId &&
      e.kind === "birth" &&
      e.startTime != null &&
      effectiveEventPrecision(e) !== "unknown"
    )
      birthTime =
        birthTime == null ? e.startTime : Math.min(birthTime, e.startTime);

  const daysPerYear = calendar?.daysPerYear ?? 0;
  const { content, tokensUsed } = fitChronicleList(
    { character: names.get(codexId) ?? codexId, currentScene },
    sortChronicleEvents(involved, calendar).map((e) => {
      const { position, relation } = markOf(e);
      return {
        marker: position,
        relation,
        dated: eventSpan(e, calendar) !== null,
        row: {
          id: e.id,
          title: e.title,
          kind: e.kind,
          ordinal: e.ordinal,
          startTime: e.startTime,
          ageAtEvent:
            birthTime != null && e.startTime != null && daysPerYear > 0
              ? Math.floor((e.startTime - birthTime) / daysPerYear)
              : null,
          precision: effectiveEventPrecision(e),
          position,
          ...revealOf(e.id),
        },
      };
    }),
    ctx.resultTokenCap,
    ctx.countTokens,
    ordersFor?.(),
  );
  return {
    name: "get_character_timeline",
    content,
    summary: `${involved.length} events for ${content.character}`,
    tokensUsed,
    ...finishExposure?.([codexId, ...orderExposureIds]),
  };
}

/** 現在(または指定)シーンの作中時刻における世界状態スナップショット（構造化JSON）。 */
export async function getChronicleState(
  ctx: CoreChronicleReadContext,
  params: Record<string, unknown>,
  exposure?: Exposure,
  admitted?: (tree: CoreTreeState) => boolean,
): Promise<CoreToolResult> {
  const projectId = requireCoreProjectId(ctx);
  const sceneId =
    String(params["sceneId"] ?? "").trim() || ctx.getTreeState().activeSceneId;
  if (!sceneId)
    return {
      name: "get_chronicle_state",
      content: null,
      summary: "No sceneId and no active scene",
      tokensUsed: 0,
      ...exposure?.finish(),
    };

  const events = await ctx.chronicle.getEvents(projectId);
  if (exposure && !admitted?.(ctx.getTreeState())) exposure = undefined;
  if (events.length === 0)
    return {
      name: "get_chronicle_state",
      content: null,
      summary: "No chronicle events",
      tokensUsed: 0,
      ...exposure?.finish(),
    };

  const [participants, sceneEvents, calendarRow, relations, { names, rows }] =
    await Promise.all([
      ctx.chronicle.listParticipants(projectId),
      ctx.chronicle.getSceneEvents(projectId),
      ctx.chronicle.getCalendar(projectId),
      ctx.chronicle.listRelations(projectId),
      readNames(ctx, projectId, exposure),
    ]);
  const tree = ctx.getTreeState();
  if (exposure && !admitted?.(tree)) exposure = undefined;
  const { nodes } = tree;
  const readingOrder = new Map(ctx.chronicle.getReadingOrder(nodes));
  const ids = collectChronicleCandidateCodexIds({
    events,
    participants,
    codexNames: names,
  });
  const view = { nodes, currentSceneId: sceneId, readingOrder };
  const { markOf } = chronicleToolScene(
    view,
    {
      events,
      sceneEvents,
      calendar: calendarRow ? calendarFromRow(calendarRow) : null,
    },
    ctx.getUiLanguage(),
  );
  const revealOf = chronicleRevealMarks(events, () => view);
  const { hidden, finishExposure, ordersFor, orderExposureIds } =
    await readToolVisibility(
      ctx,
      projectId,
      ids,
      rows,
      exposure,
      events,
      participants,
      (event) => ({ position: markOf(event).position, ...revealOf(event.id) }),
    );
  const input = dropHiddenCodexFromChronicleInput(
    { events, participants, codexNames: names },
    hidden,
  );
  const args = {
    ...input,
    sceneId,
    nodes,
    readingOrder,
    sceneEvents,
    calendar: calendarRow ? calendarFromRow(calendarRow) : null,
  };
  const anchor = resolveSnapshotSceneAnchor(sceneId, args);
  const characterIds = pickSnapshotCharacters({ ...args, anchor });
  const { snapshot, locationCodexIds } = deriveChronicleSnapshotWithRefs(
    {
      ...args,
      anchor,
      relations,
      characterIds,
      // 読む順は archived の場面とその下を含まない（buildReadingOrder）。
      revealSceneView: { nodes, currentSceneId: sceneId, readingOrder },
    },
    ctx.getUiLanguage(),
  );
  const content = calendarRow
    ? {
        ...snapshot,
        // AI が日数を数えるのに要る分だけ（CED/1 の N7・◇9・確認 161）。
        calendar: {
          daysPerYear: calendarRow.daysPerYear,
          startYear: calendarRow.startYear,
          months: calendarRow.months,
          leapRule: calendarRow.leapRule,
          reform: calendarRow.reform,
        },
      }
    : snapshot;
  return {
    ...result(
      ctx,
      "get_chronicle_state",
      content,
      `Chronicle state at scene (${anchor.source})`,
      ordersFor?.(),
    ),
    ...finishExposure?.([
      ...snapshot.characters.map(({ codexId }) => codexId),
      ...locationCodexIds,
      ...orderExposureIds,
    ]),
  };
}
