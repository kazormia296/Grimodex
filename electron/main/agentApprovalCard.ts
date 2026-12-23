import type {
  AgentApprovalCard,
  AgentApprovalFieldChange,
  AgentApprovalFieldName,
  AgentApprovalRef,
  AgentApprovalValue,
} from "../shared/agentApprovalWire.js";
import {
  agentCodexAliases,
  agentMarkdownToProseMirrorJson,
} from "../shared/agentWriteNormalization.js";
import { prosemirrorToText } from "../shared/readDomain/lib/prosemirror.js";
import {
  canonicalAgentInputValue,
  isAgentForeshadowSecretInputSupported,
  isRecord,
  MODEL_TOOL_INPUT_SPECS,
  stableCanonicalJson,
} from "./agentToolInputDigest.js";
import type { AgentApprovalEventDeleteCardFacts } from "./agentApprovalEventDeleteCard.js";
import type { AgentApprovalTreePlanCardFacts } from "./agentApprovalTreePlanCard.js";

export const AGENT_APPROVAL_CARD_MAX_CHARS = 200_000;

export type AgentApprovalFieldsTool =
  | "create_codex_entry"
  | "update_codex_entry"
  | "create_foreshadow"
  | "update_foreshadow"
  | "create_snippet";

/** 開始時の読み。参照の名前・題。読めない・無い時は null。表示専用。 */
export type AgentApprovalRefLabels = ReadonlyMap<string, string | null>;

/** update_codex_entry の今の値（保存された形のまま）。 */
export interface AgentApprovalCodexBefore {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: string;
}

export interface AgentApprovalForeshadowBefore {
  readonly id: string;
  readonly title: string;
  readonly intent: string | null;
  readonly notes: string | null;
  readonly loadBearing: string | null;
  readonly payoffConfirmed: boolean;
  readonly abandoned: boolean;
}

export type AgentApprovalUpdateRefusal =
  | "event_field_locked"
  | "event_no_change";

export type AgentApprovalCardFacts = {
  readonly refLabels: AgentApprovalRefLabels;
  readonly codexBefore?: AgentApprovalCodexBefore;
  readonly foreshadowBefore?: AgentApprovalForeshadowBefore;
  readonly eventPreview?: unknown;
  readonly updateRefusal?: AgentApprovalUpdateRefusal;
  readonly eventDelete?: Omit<
    AgentApprovalEventDeleteCardFacts,
    "eventId" | "refLabels"
  >;
  readonly linkedBefore?: boolean;
  readonly relatedBefore?: boolean;
  readonly treeNodes?: AgentApprovalTreePlanCardFacts["nodes"];
};

export type AgentApprovalCardResult =
  | { readonly kind: "card"; readonly card: AgentApprovalCard }
  | {
      readonly kind: "refused";
      readonly reason:
        | "input_unsupported"
        | "request_too_large"
        | AgentApprovalUpdateRefusal;
    };

type BeforeFields = Partial<
  Record<AgentApprovalFieldName, string | boolean | null>
>;

function readString(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function canonicalNonEmptyString(field: string, value: unknown): string {
  const text = readString(canonicalAgentInputValue(field, value, "model"));
  if (text === "") throw new Error("Expected a non-empty string");
  return text;
}

function rawNonBlankString(value: unknown): string {
  const text = readString(value);
  if (text.trim() === "") throw new Error("Expected a non-blank string");
  return text;
}

function parseAliases(value: unknown): string[] {
  const aliases: unknown = JSON.parse(readString(value));
  if (
    !Array.isArray(aliases) ||
    !aliases.every((alias) => typeof alias === "string")
  ) {
    throw new Error("Expected a JSON array of aliases");
  }
  return aliases;
}

function scalarValue(value: string | boolean): AgentApprovalValue {
  return typeof value === "boolean"
    ? { kind: "flag", value }
    : { kind: "text", text: value };
}

function fieldChange(
  field: string,
  value: unknown,
  previous: BeforeFields | null,
  refLabels: AgentApprovalRefLabels,
): AgentApprovalFieldChange | null {
  let after: string | boolean;
  switch (field) {
    case "content": {
      const json = agentMarkdownToProseMirrorJson(readString(value));
      const text = prosemirrorToText(json);
      const stored = previous ? readString(previous.content) : null;
      const before =
        stored === null ? null : readString(prosemirrorToText(stored));
      // Keep formatting changes visible as a changed field even when its text matches.
      if (
        before === text &&
        stableCanonicalJson(
          canonicalAgentInputValue(field, stored, "effective"),
        ) ===
          stableCanonicalJson(
            canonicalAgentInputValue(field, json, "effective"),
          )
      ) {
        return null;
      }
      return {
        field,
        before: before === null ? null : { kind: "text", text: before },
        after: { kind: "text", text },
      };
    }
    case "aliases": {
      const texts = parseAliases(agentCodexAliases(value));
      const before = previous ? parseAliases(previous.aliases) : null;
      if (
        before === null
          ? texts.length === 0
          : before.length === texts.length &&
            before.every((alias, index) => alias === texts[index])
      ) {
        return null;
      }
      return {
        field,
        before: before === null ? null : { kind: "texts", texts: before },
        after: { kind: "texts", texts },
      };
    }
    case "parentId":
    case "sceneId": {
      const id = readString(value);
      if (id === "") throw new Error("Expected a reference ID");
      const label = refLabels.get(id) ?? null;
      return {
        field,
        before: null,
        after: { kind: "refs", refs: [{ id, label }] },
      };
    }
    case "type":
    case "name":
    case "title":
      // 作成は照合の正準形（trim）で出す。更新は legacy の executor も Mastra も
      // trim せずに保存するので、保存値と同じ生の値で出す（空白だけは断る）。
      after = previous
        ? rawNonBlankString(value)
        : canonicalNonEmptyString(field, value);
      break;
    case "summary":
    case "intent":
    case "notes":
      after = readString(value);
      if (!previous && after === "")
        throw new Error("Expected a non-empty create field");
      break;
    case "loadBearing":
      if (
        value !== "critical" &&
        value !== "supporting" &&
        value !== "optional"
      ) {
        throw new Error("Unsupported load bearing value");
      }
      after = value;
      break;
    case "payoffConfirmed":
    case "abandoned":
      if (typeof value !== "boolean") throw new Error("Expected a flag");
      after = value;
      break;
    default:
      throw new Error("Unsupported card field");
  }

  const before = previous?.[field] ?? null;
  return before === after
    ? null
    : {
        field,
        before: before === null ? null : scalarValue(before),
        after: scalarValue(after),
      };
}

export function valueChars(value: AgentApprovalValue | null): number {
  switch (value?.kind) {
    case "text":
      return value.text.length;
    case "texts":
      return value.texts.reduce((total, text) => total + text.length, 0);
    case "refs":
      return value.refs.reduce(
        (total, ref) => total + (ref.label?.length ?? 0),
        0,
      );
    default:
      return 0;
  }
}

export function buildAgentApprovalFieldsCard(
  toolName: AgentApprovalFieldsTool,
  modelInput: Readonly<Record<string, unknown>>,
  facts: AgentApprovalCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const spec = MODEL_TOOL_INPUT_SPECS[toolName];
    if (!spec || !isRecord(modelInput)) return unsupported;
    const input: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(modelInput)) {
      if (typeof key !== "string" || !spec.fields.includes(key))
        return unsupported;
      const value = modelInput[key];
      if (value === null) return unsupported;
      if (value !== undefined) input[key] = value;
    }
    if (!isAgentForeshadowSecretInputSupported(toolName, input))
      return unsupported;

    let target: AgentApprovalRef | null = null;
    let previous: BeforeFields | null = null;
    switch (toolName) {
      case "create_codex_entry":
        if (input.type === undefined || input.name === undefined)
          return unsupported;
        break;
      case "create_foreshadow":
      case "create_snippet":
        if (input.title === undefined) return unsupported;
        break;
      case "update_codex_entry": {
        const id = canonicalNonEmptyString("id", input.id);
        const before = facts.codexBefore;
        if (!before || before.id !== id) return unsupported;
        target = { id, label: readString(before.name) };
        previous = before;
        break;
      }
      case "update_foreshadow": {
        const id = canonicalNonEmptyString("id", input.id);
        const { baseVersion } = input;
        const before = facts.foreshadowBefore;
        if (
          typeof baseVersion !== "number" ||
          !Number.isSafeInteger(baseVersion) ||
          baseVersion < 0 ||
          !before ||
          before.id !== id
        )
          return unsupported;
        target = { id, label: readString(before.title) };
        previous = before;
        break;
      }
      default:
        return unsupported;
    }

    const fields: AgentApprovalFieldChange[] = [];
    let chars = target?.label?.length ?? 0;
    for (const field of spec.fields) {
      if (field === "id" || field === "baseVersion" || field === "secret")
        continue;
      const value = input[field];
      if (value === undefined) continue;
      const change = fieldChange(field, value, previous, facts.refLabels);
      if (!change) continue;
      chars += valueChars(change.before) + valueChars(change.after);
      fields.push(change);
    }

    if (chars > AGENT_APPROVAL_CARD_MAX_CHARS) {
      return { kind: "refused", reason: "request_too_large" };
    }
    return {
      kind: "card",
      card: { layout: "fields", toolName, target, fields },
    };
  } catch {
    return unsupported;
  }
}
