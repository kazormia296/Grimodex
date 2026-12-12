import {
  chronicleSceneMarker,
  classifyEventRelation,
  compareChronicleEvents,
} from "./chronicleOrder.js";
import { effectiveEventPrecision, hasChronicleDate } from "./chronicleSpan.js";
import {
  type SnapshotSceneDate,
  resolveSnapshotSceneAnchor,
} from "./chronicleAnchorByDate.js";
import type { EventPrecision } from "../../db/schema.js";
import {
  seasonOf,
  formatChronicleDate,
  formatRelativeDays,
  type ChronicleCalendar,
  type DateLang,
} from "./chronicleTime.js";
import type { ChronicleAnchor } from "./resolveSceneAnchor.js";
import type {
  EventRow,
  ParticipantRow,
  EventRelationRow,
  SceneEventRow,
} from "./eventRows.js";
import { chronicleRevealMarks } from "./chronicleRevealMark.js";
import type {
  ChronicleRevealMark,
  ChronicleRevealView,
} from "./chronicleRevealMark.js";

// ───────── 出力上限（≤600 トークン gate の土台） ─────────
const MAX_RECENT = 8;
const MAX_OFFPAGE = 3;
const MAX_LINKED_AFTER = 4;
const MAX_CHARACTERS = 10;
const TITLE_CAP = 40;
const NOTE_CAP = 30;

export type CharacterStatus = "alive" | "dead" | "unborn" | "unknown";

export interface CharacterState {
  codexId: string;
  name: string;
  status: CharacterStatus;
  /** 暦と birth が揃うときのみ年齢。dead は死亡時年齢。不明は null。 */
  age: number | null;
  /** 最後に判明する居場所（codex 名）。不明は null。 */
  location: string | null;
}

export interface SnapshotEvent {
  eventId: string;
  title: string;
  note: string | null;
  /**
   * アンカー（現在シーンの作中時刻）から見た相対時間ラベル（例「約2年前」「同日」）。
   * 暦なし・日付欠落・アンカー未確定では null（省略）。絶対日付は使わない。
   */
  relTime: string | null;
  precision: EventPrecision;
  revealScene?: ChronicleRevealMark;
}

export interface CausalPair {
  causeTitle: string;
  effectTitle: string;
  causePrecision: EventPrecision;
  effectPrecision: EventPrecision;
}

export interface ChronicleSnapshot {
  time: {
    source: ChronicleAnchor["source"];
    startTime: number | null;
    season: string | null;
    /** アンカー出来事の日付の確度。none アンカーは null。 */
    precision: EventPrecision | null;
    /**
     * 暦駆動の整形済み日付（例「1267年4月3日 09:00」）。暦＋粒度(≠none)＋
     * startTime が揃うときのみ。無ければ null（render は season へフォールバック）。
     */
    formattedDate: string | null;
  };
  characters: CharacterState[];
  recentEvents: SnapshotEvent[];
  unresolvedCausal: CausalPair[];
  offpage: SnapshotEvent[];
}

export interface ChronicleSnapshotInput {
  anchor: ChronicleAnchor;
  sceneId?: string;
  events: EventRow[];
  participants: ParticipantRow[];
  relations: EventRelationRow[];
  sceneEvents: { sceneId: string; eventId: string }[];
  calendar: ChronicleCalendar | null;
  /** スナップショットに載せる人物 codexId（C4 の pickSnapshotCharacters で絞り込み済み）。 */
  characterIds: string[];
  /** XPROJ 済み codexId→表示名（人物・場所）。 */
  codexNames: Map<string, string>;
  /** 開示判定用。読む順と非 archived scene は呼び出し側から渡す。 */
  revealSceneView?: ChronicleRevealView;
}

function truncate(s: string, cap: number): string {
  return s.length > cap ? s.slice(0, cap) + "…" : s;
}

function snapshotPosition(
  anchor: ChronicleAnchor,
  calendar: ChronicleCalendar | null,
  sceneId?: string,
  links: { sceneId: string; eventId: string }[] = [],
) {
  const current = new Set(
    links
      .filter((link) => link.sceneId === sceneId)
      .map((link) => link.eventId),
  );
  return (event: EventRow) => {
    const relation = classifyEventRelation(event, anchor, calendar);
    if (relation !== "unknown" && current.has(event.id)) return "current";
    return relation;
  };
}

type PositionOf = ReturnType<typeof snapshotPosition>;
function isKnown(position: ReturnType<PositionOf>): boolean {
  return (
    position === "before" || position === "concurrent" || position === "current"
  );
}

/** ある時刻における人物の生死・年齢を導出（純粋）。 */
export function deriveCharacterStateAt(
  characterId: string,
  anchor: ChronicleAnchor,
  events: EventRow[],
  calendar: ChronicleCalendar | null,
): { status: CharacterStatus; age: number | null } {
  const t = anchor.startTime;
  let birthTime: number | null = null;
  let deathTime: number | null = null;
  for (const e of events) {
    if (e.primaryCodexId !== characterId) continue;
    // 不明の死亡（CED/2）は Infinity で印を付ける。確かな死亡があれば、その日に置き換わる。
    if (
      e.kind === "death" &&
      (!hasChronicleDate(e) ||
        (e.precision === "unknown" && e.startTime! <= t!))
    )
      deathTime ??= Infinity;
    if (!hasChronicleDate(e) || e.precision === "unknown") continue;
    if (e.kind === "birth")
      birthTime = Math.min(birthTime ?? e.startTime!, e.startTime!);
    else if (e.kind === "death")
      deathTime = Math.min(deathTime ?? e.startTime!, e.startTime!);
  }

  if (t == null || birthTime == null) return { status: "unknown", age: null };
  if (birthTime > t) return { status: "unborn", age: null };

  const dead = Number.isFinite(deathTime) && deathTime! <= t;
  const refTime = dead ? (deathTime as number) : t;
  const daysPerYear = calendar?.daysPerYear ?? 0;
  const age =
    daysPerYear > 0 ? Math.floor((refTime - birthTime) / daysPerYear) : null;
  return {
    status: dead ? "dead" : deathTime === Infinity ? "unknown" : "alive",
    age,
  };
}

/** 最後に判明する居場所（純粋）。primary か participant で関与し location 付きの最新 event。 */
export function deriveLastKnownLocation(
  characterId: string,
  anchor: ChronicleAnchor,
  events: EventRow[],
  participantEventIds: Set<string>,
  codexNames: Map<string, string>,
  calendar: ChronicleCalendar | null = null,
): string | null {
  const ref = deriveLastKnownLocationRef(
    characterId,
    anchor,
    events,
    participantEventIds,
    codexNames,
    calendar,
  );
  return ref?.name ?? null;
}

export function deriveLastKnownLocationRef(
  characterId: string,
  anchor: ChronicleAnchor,
  events: EventRow[],
  participantEventIds: Set<string>,
  codexNames: Map<string, string>,
  calendar: ChronicleCalendar | null = null,
): { codexId: string; name: string } | null {
  let best: EventRow | null = null;
  for (const e of events) {
    if (e.locationCodexId == null) continue;
    if (!isKnown(classifyEventRelation(e, anchor, calendar))) continue;
    const involved =
      e.primaryCodexId === characterId || participantEventIds.has(e.id);
    if (!involved) continue;
    if (best == null || compareChronicleEvents(e, best, calendar) > 0) best = e;
  }
  if (!best || best.locationCodexId == null) return null;
  const name = codexNames.get(best.locationCodexId);
  return name == null ? null : { codexId: best.locationCodexId, name };
}

// 粗い粒度（日より粗い＝厳密な日差にならない）。相対時間を「約」化する判定に使う。
// Rust パリティのため正メンバーシップ判定（!== "none" だと granularity 欠落キーで
// TS/Rust の解釈が割れる）。
const COARSE_GRANULARITY = new Set(["year", "season", "month"]);

/** アンカーからの相対時間ラベル（暦なし/日付欠落/アンカー未確定は null）。 */
function relTimeFor(
  e: EventRow,
  anchor: ChronicleAnchor,
  calendar: ChronicleCalendar | null,
  lang: DateLang,
): string | null {
  const approx =
    e.precision !== "exact" ||
    COARSE_GRANULARITY.has(e.startGranularity) ||
    COARSE_GRANULARITY.has(anchor.startGranularity);
  return formatRelativeDays(
    e.startTime,
    anchor.startTime,
    approx,
    calendar,
    lang,
  );
}

function toSnapshotEvent(
  e: EventRow,
  relTime: string | null,
  revealOf?: ReturnType<typeof chronicleRevealMarks>,
): SnapshotEvent {
  return {
    eventId: e.id,
    title: truncate(e.title, TITLE_CAP),
    note: e.note ? truncate(e.note, NOTE_CAP) : null,
    relTime,
    precision: effectiveEventPrecision(e),
    ...revealOf?.(e.id),
  };
}

function deriveRecentEvents(
  anchor: ChronicleAnchor,
  events: EventRow[],
  calendar: ChronicleCalendar | null,
  lang: DateLang,
  revealOf: ReturnType<typeof chronicleRevealMarks>,
): SnapshotEvent[] {
  return events
    .filter(
      (e) =>
        e.kind === "generic" &&
        isKnown(classifyEventRelation(e, anchor, calendar)),
    )
    .sort((a, b) => compareChronicleEvents(b, a, calendar))
    .slice(0, MAX_RECENT)
    .map((e) =>
      toSnapshotEvent(e, relTimeFor(e, anchor, calendar, lang), revealOf),
    );
}

function pickLinkedAfterEvents(
  events: readonly EventRow[],
  calendar: ChronicleCalendar | null,
  markOf: ReturnType<typeof chronicleSceneMarker>,
): EventRow[] {
  return events
    .filter((e) => {
      const { position, relation } = markOf(e);
      return (
        position === "current" &&
        relation === "after" &&
        effectiveEventPrecision(e) !== "unknown"
      );
    })
    .sort((a, b) => compareChronicleEvents(a, b, calendar))
    .slice(0, MAX_LINKED_AFTER);
}

function deriveUnresolvedCausal(
  anchor: ChronicleAnchor,
  calendar: ChronicleCalendar | null,
  positionOf: PositionOf,
  events: EventRow[],
  relations: EventRelationRow[],
): CausalPair[] {
  const byId = new Map(events.map((e) => [e.id, e] as const));
  const out: CausalPair[] = [];
  for (const r of relations) {
    const cause = byId.get(r.causeId);
    const effect = byId.get(r.effectId);
    if (!cause || !effect) continue;
    // 原因は起きた（<=anchor）が結果は未到来（>anchor）。
    if (
      isKnown(classifyEventRelation(cause, anchor, calendar)) &&
      positionOf(effect) === "after"
    ) {
      out.push({
        causeTitle: truncate(cause.title, TITLE_CAP),
        effectTitle: truncate(effect.title, TITLE_CAP),
        causePrecision: effectiveEventPrecision(cause),
        effectPrecision: effectiveEventPrecision(effect),
      });
    }
  }
  return out;
}

function deriveOffpageEvents(
  anchor: ChronicleAnchor,
  events: EventRow[],
  sceneEvents: { sceneId: string; eventId: string }[],
  calendar: ChronicleCalendar | null,
  lang: DateLang,
  revealOf: ReturnType<typeof chronicleRevealMarks>,
): SnapshotEvent[] {
  const stamped = new Set(sceneEvents.map((se) => se.eventId));
  const kindRank = (k: EventRow["kind"]) => (k === "generic" ? 1 : 0); // birth/death 優先
  return events
    .filter((e) => !stamped.has(e.id))
    .filter(
      (e) =>
        anchor.source === "none" ||
        isKnown(classifyEventRelation(e, anchor, calendar)),
    )
    .sort((a, b) => {
      const rk = kindRank(a.kind) - kindRank(b.kind);
      if (rk !== 0) return rk;
      // B1: 同じ kind 優先度の中では日時なしを末尾に置く。
      return (
        Number(hasChronicleDate(b)) - Number(hasChronicleDate(a)) ||
        compareChronicleEvents(b, a, calendar)
      );
    })
    .slice(0, MAX_OFFPAGE)
    .map((e) =>
      toSnapshotEvent(e, relTimeFor(e, anchor, calendar, lang), revealOf),
    );
}

/**
 * 構造化スナップショット（正本）を導出。LLM 文字列は renderChronicleSnapshot()。
 * lang は formattedDate（暦駆動整形）のロケール（任意・既定 ja で既存呼出を壊さない）。
 */
export function deriveChronicleSnapshot(
  input: ChronicleSnapshotInput,
  lang: string = "ja",
): ChronicleSnapshot {
  return deriveChronicleSnapshotWithRefs(input, lang).snapshot;
}

export function deriveChronicleSnapshotWithRefs(
  input: ChronicleSnapshotInput,
  lang: string = "ja",
): { snapshot: ChronicleSnapshot; locationCodexIds: string[] } {
  const { anchor, events, participants, relations, sceneEvents, calendar } =
    input;

  const positionOf = snapshotPosition(
    anchor,
    calendar,
    input.sceneId,
    sceneEvents,
  );
  const season =
    anchor.startTime != null && calendar
      ? seasonOf(anchor.startTime, calendar)
      : null;

  // 暦＋粒度(≠none)＋startTime が揃うときのみ整形済み日付を確定する。
  // 空文字は null に正規化（none/未確定の防御）。
  const formattedDate =
    calendar && anchor.startGranularity !== "none" && anchor.startTime != null
      ? formatChronicleDate(
          anchor.startTime,
          anchor.startMinute,
          anchor.startGranularity,
          calendar,
          lang === "en" ? "en" : "ja",
        ) || null
      : null;

  // characterId → 参加 eventId 集合
  const participantsByCodex = new Map<string, Set<string>>();
  for (const p of participants) {
    const set = participantsByCodex.get(p.codexEntryId);
    if (set) set.add(p.eventId);
    else participantsByCodex.set(p.codexEntryId, new Set([p.eventId]));
  }

  const locationCodexIds: string[] = [];
  const characters: CharacterState[] = input.characterIds
    .slice(0, MAX_CHARACTERS)
    .map((cid) => {
      const { status, age } = deriveCharacterStateAt(
        cid,
        anchor,
        events,
        calendar,
      );
      const location = deriveLastKnownLocationRef(
        cid,
        anchor,
        events,
        participantsByCodex.get(cid) ?? new Set(),
        input.codexNames,
        calendar,
      );
      if (location) locationCodexIds.push(location.codexId);
      return {
        codexId: cid,
        name: input.codexNames.get(cid) ?? cid,
        status,
        age,
        location: location?.name ?? null,
      };
    });

  const dateLang: DateLang = lang === "en" ? "en" : "ja";
  const revealView = input.revealSceneView;
  const revealOf: ReturnType<typeof chronicleRevealMarks> = revealView
    ? chronicleRevealMarks(events, () => revealView)
    : () => ({});
  const snapshot: ChronicleSnapshot = {
    time: {
      source: anchor.source,
      startTime: anchor.startTime,
      season,
      precision: anchor.precision,
      formattedDate,
    },
    characters,
    recentEvents: deriveRecentEvents(
      anchor,
      events,
      calendar,
      dateLang,
      revealOf,
    ),
    unresolvedCausal: deriveUnresolvedCausal(
      anchor,
      calendar,
      positionOf,
      events,
      relations,
    ),
    offpage: deriveOffpageEvents(
      anchor,
      events,
      sceneEvents,
      calendar,
      dateLang,
      revealOf,
    ),
  };
  return { snapshot, locationCodexIds };
}

const MAX_PICK_CHARACTERS = 10;

/**
 * スナップショットに載せる人物 codexId を選ぶ（Phase 1 固定ルール・純粋）。
 * 0. ユーザーが @mention で明示した人物（mentionedCodexIds）= 最優先 seed。
 *    cap が一杯でも捨てない（「この人物について聞きたい」という明示意図のため）。
 * 1. 現在シーンに L4 注入済みの codex（sceneCodexIds）
 * 2. anchor 以前の直近 K=8 イベントの primaryCodexId と participants
 * none アンカーは状態が定まらないため空（D1: オフページのみ）。@mention 人物も
 * 状態が導出できないので含めない（off-page は別レイヤで扱う）。
 */
export function pickSnapshotCharacters(args: {
  anchor: ChronicleAnchor;
  events: EventRow[];
  participants: ParticipantRow[];
  sceneCodexIds?: string[];
  mentionedCodexIds?: string[];
  max?: number;
  sceneId?: string;
  sceneEvents?: SceneEventRow[];
  calendar?: ChronicleCalendar | null;
}): string[] {
  if (args.anchor.source === "none") return [];
  // @mention 人物を最初に積むことで、Set の挿入順 → 末尾 slice の cap でも
  // 確実に生き残る（明示意図 > scene L4 > recent の優先度）。
  const ids = new Set<string>([
    ...(args.mentionedCodexIds ?? []),
    ...(args.sceneCodexIds ?? []),
  ]);
  const calendar = args.calendar ?? null;
  const positionOf = snapshotPosition(
    args.anchor,
    calendar,
    args.sceneId,
    args.sceneEvents,
  );
  const recent = args.events
    .filter((e) => isKnown(positionOf(e)))
    .sort((a, b) => compareChronicleEvents(b, a, calendar))
    .slice(0, MAX_RECENT);
  const recentIds = new Set(recent.map((e) => e.id));
  for (const e of recent) if (e.primaryCodexId) ids.add(e.primaryCodexId);
  for (const p of args.participants)
    if (recentIds.has(p.eventId)) ids.add(p.codexEntryId);
  return [...ids].slice(0, args.max ?? MAX_PICK_CHARACTERS);
}

/**
 * フェッチ済みデータからアンカー解決→人物選定→derive→render までを一括（純粋）。
 * 自動のまとめ（push。chatContextPreparationComposition の buildChronicleSnapshotTextForScene）が使う。
 * 空文字になる場合は undefined（注入スキップ）。
 *
 * **この関数は、出来事の秘匿も、Codex の hidden の人物も判定しない**（CSR/1：出来事は全部渡す。
 * 守る印は Codex の hidden だけ）。hidden の人物は、呼び出し側が、人物を選ぶ前に
 * `dropHiddenCodexFromChronicleInput`（chronicleHiddenCodex.ts）で入力から除くこと。除かずに呼ぶと、
 * hidden の人物の名前・id が出る（人物は `codexNames.get(cid) ?? cid` で、名前が無ければ id で出る）。
 */
export function assembleChronicleSnapshotText(args: {
  sceneId: string;
  events: EventRow[];
  participants: ParticipantRow[];
  relations: EventRelationRow[];
  sceneEvents: SceneEventRow[];
  calendar: ChronicleCalendar | null;
  readingOrder: Map<string, number>;
  codexNames: Map<string, string>;
  sceneCodexIds?: string[];
  /** @mention で明示された人物 codexId（最優先で snapshot に含める）。 */
  mentionedCodexIds?: string[];
  nodes?: readonly SnapshotSceneDate[];
  /** 開示判定用の読む順と非 archived scene。 */
  revealSceneView?: ChronicleRevealView;
  lang: string;
}): string | undefined {
  const anchor = resolveSnapshotSceneAnchor(args.sceneId, args);
  const characterIds = pickSnapshotCharacters({ ...args, anchor });
  const snapshot = deriveChronicleSnapshot(
    { ...args, anchor, characterIds },
    args.lang,
  );
  const markOf = chronicleSceneMarker({
    ...args,
    sceneId: args.readingOrder.has(args.sceneId) ? args.sceneId : null,
    anchor,
  });
  const selectedIds = new Set(snapshot.recentEvents.map((e) => e.eventId));
  const concurrentIds = new Set(
    args.events
      .filter(
        (e) => selectedIds.has(e.id) && markOf(e).position === "concurrent",
      )
      .map((e) => e.id),
  );
  const linkedAfter = pickLinkedAfterEvents(args.events, args.calendar, markOf);
  const revealView = args.revealSceneView;
  const revealOf = revealView
    ? chronicleRevealMarks(linkedAfter, () => revealView)
    : undefined;
  const text = renderChronicleSnapshot(
    snapshot,
    args.lang,
    concurrentIds,
    linkedAfter.map((e) => toSnapshotEvent(e, null, revealOf)),
  );
  return text.trim() ? text : undefined;
}

// ───────── render（lang 別ラベル・純粋） ─────────
interface Labels {
  timeSeason: (season: string) => string;
  timeOrderOnly: string;
  timeUndetermined: string;
  timeProxySuffix: string;
  precisionSuffix: (p: "approx" | "unknown") => string;
  charactersHeader: string;
  status: Record<CharacterStatus, string>;
  age: (n: number) => string;
  location: (loc: string) => string;
  recentHeader: string;
  concurrentHeader: string;
  concurrentIntro: string;
  causalHeader: string;
  causalLine: (cause: string, effect: string) => string;
  offpageHeader: string;
  linkedAfterHeader: string;
  linkedAfterSuffix: string;
  unrevealedSuffix: string;
  unrevealedInstruction: string;
}

const LABELS: Record<"ja" | "en", Labels> = {
  ja: {
    timeSeason: (s) => `作中時刻: ${s}`,
    timeOrderOnly: "作中時刻: 作中順序のみ（暦未設定）",
    timeUndetermined: "作中時刻: 未確定",
    timeProxySuffix: "（近傍シーンから推定）",
    precisionSuffix: (p) =>
      p === "approx" ? "（日付はおおよそ）" : "（日付は不確実）",
    charactersHeader: "登場人物の状況:",
    status: { alive: "存命", dead: "故人", unborn: "未誕生", unknown: "不明" },
    age: (n) => `${n}歳`,
    location: (loc) => `所在: ${loc}`,
    recentHeader: "これまでの主な出来事:",
    concurrentHeader: "同じ頃の出来事:",
    concurrentIntro: "今の場面と同じ頃に進んでいる。前後は決められない。",
    causalHeader: "未回収の因果:",
    causalLine: (c, e) => `「${c}」→ いずれ「${e}」`,
    offpageHeader: "本文未描写の背景:",
    linkedAfterHeader: "今の場面に結び付いた出来事:",
    linkedAfterSuffix: "（この場面の日付より後）",
    unrevealedSuffix: "（読者にはまだ明かされていない）",
    unrevealedInstruction:
      "まだ明かされていない出来事は、本文で、読者が知っていることとして書かない。",
  },
  en: {
    timeSeason: (s) => `Story time: ${s}`,
    timeOrderOnly: "Story time: narrative order only (no calendar)",
    timeUndetermined: "Story time: not determined",
    timeProxySuffix: " (estimated from a nearby scene)",
    precisionSuffix: (p) =>
      p === "approx" ? " (date approximate)" : " (date uncertain)",
    charactersHeader: "Character status:",
    status: {
      alive: "alive",
      dead: "deceased",
      unborn: "not yet born",
      unknown: "unknown",
    },
    age: (n) => `age ${n}`,
    location: (loc) => `location: ${loc}`,
    recentHeader: "Main events so far:",
    concurrentHeader: "Events around the same time:",
    concurrentIntro:
      "These run around the same time as the current scene; their order cannot be determined.",
    causalHeader: "Unresolved causes:",
    causalLine: (c, e) => `"${c}" → will lead to "${e}"`,
    offpageHeader: "Off-page background:",
    linkedAfterHeader: "Events linked to the current scene:",
    linkedAfterSuffix: " (after this scene's date)",
    unrevealedSuffix: " (not yet revealed to readers)",
    unrevealedInstruction:
      "Do not write events not yet revealed to readers as if readers already knew them.",
  },
};

// ───────── トークン予算（≤600）強制 ─────────
// countTokens(contextBuilder) と同じ heuristic（CJK≒1tok/字・他≒1/3）を複製。
// chronicle module を chat feature に依存させないため import せず複製する。
const CJK_CHAR_RE =
  /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef\u{20000}-\u{2ffff}]/gu;
function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = text.match(CJK_CHAR_RE)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 3);
}

const RENDER_TOKEN_BUDGET = 600;
const NAME_CAP = 24;

interface RenderLevel {
  recent: number;
  offpage: number;
  notes: boolean;
  /** 相対時間ラベル（relTime）を出来事行に付すか。note より後に削る。 */
  dates: boolean;
  charDetail: boolean;
}
// 縮約の優先順（spec §C4: offpage → recent → 詳細 note → 相対時間 の順に削る）。
// recent の枠は「同じ頃」と共有し、「同じ頃」の行から先に落ちる（M1a）。
// 相対時間（時間距離）は note より整合性価値が高いので note の後に落とす。
const RENDER_LEVELS: RenderLevel[] = [
  {
    recent: MAX_RECENT,
    offpage: MAX_OFFPAGE,
    notes: true,
    dates: true,
    charDetail: true,
  },
  {
    recent: MAX_RECENT,
    offpage: MAX_OFFPAGE,
    notes: false,
    dates: true,
    charDetail: true,
  },
  { recent: 6, offpage: 2, notes: false, dates: true, charDetail: true },
  { recent: 4, offpage: 1, notes: false, dates: true, charDetail: true },
  { recent: 3, offpage: 0, notes: false, dates: true, charDetail: true },
  { recent: 3, offpage: 0, notes: false, dates: false, charDetail: true },
  { recent: 2, offpage: 0, notes: false, dates: false, charDetail: false },
  { recent: 0, offpage: 0, notes: false, dates: false, charDetail: false },
];

function renderAtLevel(
  snapshot: ChronicleSnapshot,
  L: Labels,
  o: RenderLevel,
  concurrentIds: ReadonlySet<string> | undefined,
  linkedAfter: readonly SnapshotEvent[],
): string {
  const lines: string[] = [];
  const precisionSuffix = (p: EventPrecision | null) =>
    p === "approx" || p === "unknown" ? L.precisionSuffix(p) : "";
  // 直近の採用枠を共有し、縮約時は「同じ頃」の行から落とす。
  const recent = snapshot.recentEvents
    .filter((e) => !concurrentIds?.has(e.eventId))
    .slice(0, o.recent);
  const concurrent = snapshot.recentEvents
    .filter((e) => concurrentIds?.has(e.eventId))
    .slice(0, o.recent - recent.length);
  const offpage = snapshot.offpage.slice(0, o.offpage);
  const unrevealed = (e: SnapshotEvent) =>
    e.revealScene?.revealedToReader === false;

  // 整形済み日付があればそれを基底に（proxy/precision suffix は従来通り付与）。
  // 無ければ season → 暦未設定なら順序のみ、の従来フォールバック。
  if (snapshot.time.source !== "none") {
    let timeLine = snapshot.time.formattedDate
      ? L.timeSeason(snapshot.time.formattedDate)
      : snapshot.time.season
        ? L.timeSeason(snapshot.time.season)
        : L.timeOrderOnly;
    if (snapshot.time.source === "proxy") timeLine += L.timeProxySuffix;
    timeLine += precisionSuffix(snapshot.time.precision);
    lines.push(timeLine);
  }

  if (snapshot.characters.length > 0) {
    lines.push(L.charactersHeader);
    for (const c of snapshot.characters) {
      const parts = [L.status[c.status]];
      if (o.charDetail && c.age != null) parts.push(L.age(c.age));
      if (o.charDetail && c.location) parts.push(L.location(c.location));
      lines.push(`- ${truncate(c.name, NAME_CAP)}: ${parts.join("、")}`);
    }
  }

  // 出来事行: タイトル（相対時間）（note）。相対時間は note より前・先に消えない。
  const eventLine = (
    e: SnapshotEvent,
    dateSuffix = o.dates && e.relTime ? `（${e.relTime}）` : "",
  ): string =>
    `- ${e.title}${dateSuffix}${
      o.notes && e.note ? `（${e.note}）` : ""
    }${precisionSuffix(e.precision)}${unrevealed(e) ? L.unrevealedSuffix : ""}`;

  if (recent.length > 0) {
    lines.push(L.recentHeader);
    for (const e of recent) {
      lines.push(eventLine(e));
    }
  }

  if (concurrent.length > 0) {
    lines.push(L.concurrentHeader, L.concurrentIntro);
    for (const e of concurrent) {
      lines.push(eventLine(e, ""));
    }
  }

  // 因果は高価値・小サイズなので常に全件。
  if (snapshot.unresolvedCausal.length > 0) {
    lines.push(L.causalHeader);
    for (const c of snapshot.unresolvedCausal) {
      lines.push(
        `- ${L.causalLine(c.causeTitle + precisionSuffix(c.causePrecision), c.effectTitle + precisionSuffix(c.effectPrecision))}`,
      );
    }
  }

  if (offpage.length > 0) {
    lines.push(L.offpageHeader);
    for (const e of offpage) {
      lines.push(eventLine(e));
    }
  }

  if (linkedAfter.length > 0) {
    lines.push(L.linkedAfterHeader);
    for (const e of linkedAfter) {
      lines.push(eventLine(e, L.linkedAfterSuffix));
    }
  }

  if (snapshot.time.source === "none" && lines.length > 0)
    lines.unshift(L.timeUndetermined);

  if (
    recent.some(unrevealed) ||
    concurrent.some(unrevealed) ||
    offpage.some(unrevealed) ||
    linkedAfter.some(unrevealed)
  )
    lines.unshift(L.unrevealedInstruction);

  return lines.join("\n");
}

/**
 * 構造化スナップショットを自動注入用のテキストへ。
 * ≤600 トークンに収まる最初の詳細度を採用。
 *
 * NOTE: ここの ≤600 は `estimateTokens`（heuristic）による soft-cap。実送信時の
 * 予算の正本は contextBuilder 側で、CHRONICLE レイヤは `trimChronicleText` により
 * PLOT_THREAD の次・L5 より先に削られる。encoder ベースの countTokens と heuristic に
 * 乖離があっても、この二次トリムが最終的にコンテキスト窓を守る。
 */
export function renderChronicleSnapshot(
  snapshot: ChronicleSnapshot,
  lang: string,
  concurrentIds?: ReadonlySet<string>,
  linkedAfter: readonly SnapshotEvent[] = [],
): string {
  const L = LABELS[lang === "en" ? "en" : "ja"];
  let out = "";
  for (const level of RENDER_LEVELS) {
    out = renderAtLevel(snapshot, L, level, concurrentIds, linkedAfter);
    if (estimateTokens(out) <= RENDER_TOKEN_BUDGET) return out;
  }
  return out;
}
