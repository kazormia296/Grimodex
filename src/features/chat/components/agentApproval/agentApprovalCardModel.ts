import type {
  AgentApprovalCard,
  AgentApprovalFieldChange,
  AgentApprovalFieldName,
  AgentApprovalRef,
  AgentApprovalTreeChange,
  AgentApprovalValue,
} from "@/../electron/shared/agentApprovalWire";
import { formatChronicleDate } from "@/features/chronicle/chronicleTime";
import type { ChronicleCalendar } from "@/features/chronicle/chronicleTime";

export type Translate = (
  key: string,
  options?: Record<string, unknown>,
) => string;

export interface ValueContext {
  readonly t: Translate;
  readonly lang: "ja" | "en";
  readonly toolName: string;
  /** 暦の欄があるカードは、暦を読めた時だけ値を整形する。 */
  readonly calendar: ChronicleCalendar | null;
}

const TOOLS_BY_LAYOUT: Record<AgentApprovalCard["layout"], readonly string[]> =
  {
    fields: [
      "create_codex_entry",
      "update_codex_entry",
      "create_foreshadow",
      "update_foreshadow",
      "create_snippet",
      "create_event",
      "update_event",
    ],
    delete: ["delete_event"],
    scene_link: ["stamp_scene_event", "unstamp_scene_event"],
    event_relation: ["add_event_relation", "remove_event_relation"],
    participants: ["set_event_participants"],
    tree: ["apply_ai_tree_plan"],
  };

/**
 * 欄の呼び名は、今の画面の語がある欄はその key を使う。意図と払い出し
 * 成立は、画面の語が「（任意）」や操作の言い方を含むので別に持つ。
 */
const FIELD_LABEL_KEYS: Record<AgentApprovalFieldName, string> = {
  type: "codex.typeLabel",
  name: "codex.nameLabel",
  summary: "codex.summaryLabel",
  content: "codex.detail.contentLabel",
  aliases: "chat.agentApproval.field.aliases",
  parentId: "codex.relation.parent",
  title: "foreshadow.create.titleLabel",
  intent: "chat.agentApproval.field.intent",
  notes: "foreshadow.edit.notesLabel",
  loadBearing: "foreshadow.loadBearing.sectionLabel",
  payoffConfirmed: "chat.agentApproval.field.payoffConfirmed",
  abandoned: "foreshadow.edit.abandonedLabel",
  sceneId: "chat.agentApproval.field.scene",
  note: "foreshadow.edit.notesLabel",
  kind: "chronicle.kindLabel",
  precision: "chronicle.precisionLabel",
  dateOrigin: "chronicle.dateOriginLabel",
  primaryCodexId: "chronicle.primaryCodex",
  locationCodexId: "chronicle.location",
  startTime: "chronicle.startTime",
  endTime: "chronicle.endTime",
  startMinute: "chat.agentApproval.field.startMinute",
  endMinute: "chat.agentApproval.field.endMinute",
  startGranularity: "chronicle.startGranularity",
  endGranularity: "chronicle.endGranularity",
  revealSceneId: "chronicle.revealSceneLabel",
  participantCodexIds: "chat.agentApproval.field.participants",
  sceneIds: "chronicle.linkedScenes",
};

const CODE_LABEL_KEYS: Partial<
  Record<AgentApprovalFieldName, Record<string, string>>
> = {
  type: {
    character: "codex.character",
    location: "codex.location",
    item: "codex.item",
    lore: "codex.lore",
  },
  kind: {
    generic: "chronicle.kind.generic",
    birth: "chronicle.kind.birth",
    death: "chronicle.kind.death",
  },
  precision: {
    exact: "chronicle.precision.exact",
    approx: "chronicle.precision.approx",
    unknown: "chronicle.precision.unknown",
  },
  dateOrigin: {
    "app-provisional": "chronicle.dateOrigin.provisional",
  },
  startGranularity: granularityKeys(),
  endGranularity: granularityKeys(),
  loadBearing: {
    critical: "foreshadow.loadBearing.critical",
    supporting: "foreshadow.loadBearing.supporting",
    optional: "foreshadow.loadBearing.optional",
  },
};

function granularityKeys(): Record<string, string> {
  return Object.fromEntries(
    ["none", "season", "year", "month", "day", "time"].map((code) => [
      code,
      `chronicle.granularity.${code}`,
    ]),
  );
}

const VALUE_KINDS: readonly string[] = [
  "text",
  "number",
  "flag",
  "texts",
  "refs",
];

function isShownValue(value: unknown): boolean {
  if (value === null) return true;
  return (
    typeof value === "object" &&
    VALUE_KINDS.includes((value as { kind?: string }).kind ?? "")
  );
}

export const NODE_TYPES: readonly string[] = ["folder", "scene", "note"];

function isShownChange(change: AgentApprovalTreeChange): boolean {
  if (change.op === "rename") return true;
  if (change.op !== "create" && change.op !== "move") return false;
  if (change.op === "create" && !NODE_TYPES.includes(change.nodeType))
    return false;
  return ["first", "last", "after"].includes(change.position?.kind);
}

/** 作成は書き換え後だけを、ほかは今と書き換え後を並べる（DR-A2-16）。 */
export function isCreateTool(toolName: string): boolean {
  return toolName.startsWith("create_");
}

/**
 * カードの中身を全部示せる形かを確かめる。示せないカードに承認の
 * ボタンは出さない（DR-A2-16）。
 */
export function isDisplayableCard(card: AgentApprovalCard): boolean {
  if (!TOOLS_BY_LAYOUT[card.layout]?.includes(card.toolName)) return false;
  switch (card.layout) {
    case "fields":
      // 何も示せないカードと、作成と対象の有無が食い違うカードは出さない。
      return (
        areShownFields(card.fields) &&
        card.fields.length > 0 &&
        isCreateTool(card.toolName) === (card.target === null)
      );
    case "delete":
      return areShownFields(card.fields) && !isIncompleteCard(card);
    case "participants":
      return !isIncompleteCard(card);
    case "tree":
      return (
        Array.isArray(card.changes) &&
        card.changes.length > 0 &&
        card.changes.every(isShownChange)
      );
    default:
      return true;
  }
}

function areShownFields(fields: readonly AgentApprovalFieldChange[]): boolean {
  return (
    Array.isArray(fields) &&
    fields.every(
      ({ field, before, after }) =>
        Object.hasOwn(FIELD_LABEL_KEYS, field) &&
        isShownValue(before) &&
        isShownValue(after),
    )
  );
}

/**
 * 削除と参加者の置き換えで、全件を示せないカードか。全件の印が無い場合と、
 * 消える・入れ替わる相手に名前の読めない行がある場合（DR-A2-16）。
 */
export function isIncompleteCard(card: AgentApprovalCard): boolean {
  let refs: readonly (AgentApprovalRef | null)[];
  if (card.layout === "delete") {
    if (card.removals?.complete !== true) return true;
    const { participants, scenes, relations } = card.removals;
    refs = [
      card.target,
      ...participants.map((participant) => participant.entry),
      ...scenes,
      ...relations.flatMap(({ cause, effect }) => [cause, effect]),
    ];
  } else if (card.layout === "participants") {
    if (card.complete !== true) return true;
    refs = [
      card.event,
      ...[...card.before, ...card.after].map(
        (participant) => participant.entry,
      ),
    ];
  } else return false;
  return refs.some((ref) => !ref || ref.label === null);
}

export function cardNeedsCalendar(card: AgentApprovalCard): boolean {
  if (card.layout !== "fields" && card.layout !== "delete") return false;
  return (
    Array.isArray(card.fields) &&
    card.fields.some(
      ({ field }) => field === "startTime" || field === "endTime",
    )
  );
}

export function headingKey(card: AgentApprovalCard): string {
  const prefix = "chat.agentApproval.heading.";
  switch (card.layout) {
    case "fields":
      return `${prefix}${isCreateTool(card.toolName) ? "create" : "update"}`;
    case "delete":
      return `${prefix}delete`;
    case "scene_link":
      return `${prefix}sceneLink`;
    case "event_relation":
      return `${prefix}relation`;
    case "participants":
      return `${prefix}participants`;
    case "tree":
      return `${prefix}tree`;
  }
}

export function fieldLabelKey(
  field: AgentApprovalFieldName,
  toolName: string,
): string {
  if (field === "content" && toolName === "create_snippet")
    return "snippets.detail.contentLabel";
  return FIELD_LABEL_KEYS[field];
}

export function refLabel(ref: AgentApprovalRef, t: Translate): string {
  if (ref.label === null) return t("chat.agentApproval.unreadable");
  return ref.label === "" ? t("common.untitled") : ref.label;
}

export function withDetail(
  name: string,
  detail: string,
  lang: ValueContext["lang"],
): string {
  return lang === "ja" ? `${name}（${detail}）` : `${name} (${detail})`;
}

function clock(minute: number): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(Math.floor(minute / 60))}:${two(minute % 60)}`;
}

/** 値を行の並びにする。切り詰めない。空は「（なし）」。 */
export function valueLines(
  field: AgentApprovalFieldName,
  value: AgentApprovalValue | null,
  { t, lang, calendar }: ValueContext,
): readonly string[] {
  const empty = [t("chat.agentApproval.empty")];
  if (value === null)
    return field === "loadBearing"
      ? [t("foreshadow.loadBearing.unset")]
      : empty;
  switch (value.kind) {
    case "text": {
      const key = CODE_LABEL_KEYS[field]?.[value.text];
      if (key) return [t(key)];
      return value.text === "" ? empty : [value.text];
    }
    case "number": {
      // 粒度の欄が同じカードに来るとは限らないので、日付まで示す。
      if ((field === "startTime" || field === "endTime") && calendar)
        return [
          formatChronicleDate(value.value, null, "day", calendar, lang) ||
            String(value.value),
        ];
      if (field === "startMinute" || field === "endMinute")
        return [clock(value.value)];
      return [String(value.value)];
    }
    case "flag":
      return [t(`chat.agentApproval.${value.value ? "yes" : "no"}`)];
    case "texts":
      return value.texts.length ? value.texts : empty;
    case "refs":
      return value.refs.length
        ? value.refs.map((ref) => refLabel(ref, t))
        : empty;
  }
}
