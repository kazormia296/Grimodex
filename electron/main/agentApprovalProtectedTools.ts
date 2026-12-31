import { createHash } from "node:crypto";
import { AGENT_APPROVAL_PROTECTED_TOOL_NAMES } from "../shared/agentApprovalChannel.js";
import { AGENT_APPROVAL_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES } from "../shared/agentRunLimits.js";
import type { AnalysisReadBasisEntryV1 } from "../shared/agentRunTypes.js";

/** Main-owned list; renderer tool classifications never authorize this set. */
export const AGENT_APPROVAL_PROTECTED_TOOLS: ReadonlySet<string> =
  new Set<string>(AGENT_APPROVAL_PROTECTED_TOOL_NAMES);

export const MASTRA_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "delete_event",
  "remove_event_relation",
  "apply_ai_tree_plan",
]);

export function mastraApprovalArgsTooLarge(
  name: string,
  input: unknown,
): boolean {
  if (!MASTRA_APPROVAL_TOOLS.has(name)) return false;
  // N-API は絶対値が 2^53 を超える整数を f64 で渡す。serde_json の .0 と指数表記で増える分も見込む。
  let extraBytes = 0;
  const json = JSON.stringify(input, (_, value: unknown) => {
    if (typeof value === "number") {
      const n = Math.abs(value);
      if (n > 2 ** 53 && n < 1e21)
        extraBytes +=
          n < 1e16
            ? 2
            : Math.max(0, n.toExponential().length - String(n).length);
    }
    return value;
  });
  return (
    Buffer.byteLength(json, "utf8") + extraBytes >
    AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES
  );
}

export type MastraRefusedApprovalArgs = {
  reason: "request_too_large";
  digest: string;
};

/** Native は失敗の文も JSON の照合値で保存する。印だけでは固定文に戻さない。 */
export function recalledMastraApprovalError(call: Record<string, unknown>) {
  const { toolName, state, args, errorText } = call;
  if (
    state !== "output-error" ||
    typeof toolName !== "string" ||
    !MASTRA_APPROVAL_TOOLS.has(toolName) ||
    !hasFields(args, ["reason", "digest"]) ||
    args.reason !== "request_too_large" ||
    typeof args.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(args.digest)
  )
    return;
  return Object.values(AGENT_APPROVAL_FIXED_TEXT_LOCALES).find(
    ({ tooLarge }) =>
      errorText ===
      `sha256:${createHash("sha256").update(JSON.stringify(tooLarge)).digest("hex")}`,
  )?.tooLarge;
}

export const AGENT_APPROVAL_VERSIONED_TOOLS: ReadonlySet<string> = new Set([
  "update_codex_entry",
  "update_foreshadow",
  "update_event",
  "delete_event",
  "set_event_participants",
  "apply_ai_tree_plan",
]);

export interface AgentEventDeleteExpected {
  readonly kind: "delete_event";
  readonly participants: readonly {
    readonly codexEntryId: string;
    readonly role: string | null;
  }[];
  readonly sceneLinks: readonly {
    readonly sceneId: string;
    readonly linkIncarnation: string;
  }[];
  readonly effectEventIds: readonly string[];
  readonly causeEventIds: readonly string[];
}

export type AgentApprovalExpected =
  | AgentEventDeleteExpected
  | {
      readonly kind: "scene_event_link";
      readonly linkIncarnation: string | null;
      readonly eventVersion: number;
    }
  | {
      readonly kind: "event_relation";
      readonly related: boolean;
      readonly causeVersion: number;
      readonly effectVersion: number;
    };

export function agentApprovalExpectedKind(
  toolName: string,
): AgentApprovalExpected["kind"] | null {
  switch (toolName) {
    case "delete_event":
      return "delete_event";
    case "stamp_scene_event":
    case "unstamp_scene_event":
      return "scene_event_link";
    case "add_event_relation":
    case "remove_event_relation":
      return "event_relation";
    default:
      return null;
  }
}

function hasFields(
  value: unknown,
  fields: readonly string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

function distinctIds(ids: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** DR-A2T-3 compares sets. Keep roles and link incarnations verbatim. */
export function normalizeAgentEventDeleteExpected(
  expected: AgentEventDeleteExpected,
): AgentEventDeleteExpected | null {
  if (
    !hasFields(expected, [
      "kind",
      "participants",
      "sceneLinks",
      "effectEventIds",
      "causeEventIds",
    ]) ||
    expected.kind !== "delete_event"
  )
    return null;
  const { participants, sceneLinks, effectEventIds, causeEventIds } = expected;
  if (
    !Array.isArray(participants) ||
    !Array.isArray(sceneLinks) ||
    !Array.isArray(effectEventIds) ||
    !Array.isArray(causeEventIds) ||
    !participants.every(
      (row) =>
        hasFields(row, ["codexEntryId", "role"]) &&
        (row.role === null || typeof row.role === "string"),
    ) ||
    !sceneLinks.every(
      (row) =>
        hasFields(row, ["sceneId", "linkIncarnation"]) &&
        typeof row.linkIncarnation === "string",
    ) ||
    !distinctIds(participants.map(({ codexEntryId }) => codexEntryId)) ||
    !distinctIds(sceneLinks.map(({ sceneId }) => sceneId)) ||
    !distinctIds(effectEventIds) ||
    !distinctIds(causeEventIds)
  )
    return null;
  return {
    kind: "delete_event",
    participants: participants
      .map(({ codexEntryId, role }) => ({ codexEntryId, role }))
      .sort((a, b) => compareIds(a.codexEntryId, b.codexEntryId)),
    sceneLinks: sceneLinks
      .map(({ sceneId, linkIncarnation }) => ({ sceneId, linkIncarnation }))
      .sort((a, b) => compareIds(a.sceneId, b.sceneId)),
    effectEventIds: [...effectEventIds].sort(),
    causeEventIds: [...causeEventIds].sort(),
  };
}

export function agentApprovalRequiresBodyWrite(
  toolName: string,
  modelInput: Record<string, unknown>,
): boolean {
  if (toolName !== "apply_ai_tree_plan") return false;
  const ops = modelInput.ops;
  return (
    Array.isArray(ops) &&
    ops.some(
      (op) =>
        op !== null &&
        typeof op === "object" &&
        "op" in op &&
        op.op === "create" &&
        "synopsis" in op &&
        typeof op.synopsis === "string" &&
        op.synopsis.trim() !== "",
    )
  );
}

export interface AgentApprovalObservation {
  /** 構成案の再読専用。台帳の basis や Native の版には含めない。 */
  readonly treeStateHash?: string;
  readonly basis: readonly AnalysisReadBasisEntryV1[] | null;
  readonly baseVersions:
    | readonly { readonly id: string; readonly version: number }[]
    | null;
  readonly expected: AgentApprovalExpected | null;
}

/** Version state frozen into an approval-exchange capability for Native. */
export interface AgentApprovalApprovedTarget {
  readonly baseVersions:
    | readonly { readonly id: string; readonly version: number }[]
    | null;
  readonly expected: AgentApprovalExpected | null;
}

/** apply_ai_tree_plan の版の要否。作成だけなら不要、形の分からない plan は null（拒む）。 */
export function agentTreePlanRequiresVersion(ops: unknown): boolean | null {
  if (!Array.isArray(ops) || ops.length === 0) return null;
  for (const op of ops) {
    if (
      op === null ||
      typeof op !== "object" ||
      Array.isArray(op) ||
      !("op" in op) ||
      (op.op !== "create" && op.op !== "move" && op.op !== "rename") ||
      ((op.op === "move" || op.op === "rename") &&
        (!("nodeId" in op) ||
          typeof op.nodeId !== "string" ||
          op.nodeId.length === 0))
    ) {
      return null;
    }
  }
  return ops.some((op) => op.op !== "create");
}
