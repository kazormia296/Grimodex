import type {
  AgentApprovalRef,
  AgentApprovalTreeChange,
  AgentApprovalTreePosition,
} from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  type AgentApprovalCardResult,
} from "./agentApprovalCard.js";
import { readObject, readOwn } from "./agentApprovalEventCard.js";

export interface AgentApprovalTreePlanCardFacts {
  readonly ops: unknown;
  readonly nodes: ReadonlyMap<
    string,
    { readonly title: string | null; readonly parentId: string | null }
  >;
}

// カードの件数上限が決まるまで、reader の MAX_TREE_NODES と同じ値を仮置きする。
const MAX_OPS = 2000;
const TEMP_ID_PREFIX = "tmp:";

function readString(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function readId(value: unknown): string {
  const id = readString(value);
  if (id === "") throw new Error("Expected a non-empty ID");
  return id;
}

export function buildAgentApprovalTreePlanCard(
  facts: AgentApprovalTreePlanCardFacts,
): AgentApprovalCardResult {
  const unsupported = { kind: "refused", reason: "input_unsupported" } as const;
  try {
    const { ops, nodes } = facts;
    if (
      !Array.isArray(ops) ||
      Object.getPrototypeOf(ops) !== Array.prototype ||
      Object.hasOwn(ops, "__proto__")
    )
      return unsupported;
    const length = readOwn(ops, "length");
    if (
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length < 1
    )
      return unsupported;

    // 後続の作成も参照できるよう、仮 ID と題を先に集める。
    const tempTitles = new Map<string, string>();
    const entries = [];
    for (let index = 0; index < length; index++) {
      const data = readObject(readOwn(ops, index));
      const op = readOwn(data, "op");
      if (op === "create") {
        const tempId = readId(readOwn(data, "tempId"));
        const title = readString(readOwn(data, "title"));
        if (!tempId.startsWith(TEMP_ID_PREFIX) || tempTitles.has(tempId))
          return unsupported;
        tempTitles.set(tempId, title);
        entries.push({ op, data, tempId, title } as const);
      } else if (op === "move" || op === "rename") {
        entries.push({ op, data } as const);
      } else {
        return unsupported;
      }
    }

    let chars = 0;
    function makeRef(id: string, label: string | null): AgentApprovalRef {
      chars += label?.length ?? 0;
      return { id, label };
    }
    function existingRef(id: string): AgentApprovalRef {
      return makeRef(id, nodes.get(id)?.title ?? null);
    }
    function resolveRef(id: string): AgentApprovalRef {
      if (!id.startsWith(TEMP_ID_PREFIX)) return existingRef(id);
      const title = tempTitles.get(id);
      if (title === undefined) throw new Error("Unknown temporary ID");
      return makeRef(id, title);
    }
    function parentRef(value: unknown): AgentApprovalRef | null {
      return value === null ? null : resolveRef(readId(value));
    }
    function readPosition(data: object): AgentApprovalTreePosition {
      const pos = readOwn(data, "pos");
      if (pos === undefined && !Object.hasOwn(data, "pos"))
        return { kind: "last" };
      const position = readObject(pos);
      const after = readOwn(position, "afterRef");
      if (after === undefined && !Object.hasOwn(position, "afterRef"))
        return { kind: "last" };
      if (after === null) return { kind: "first" };
      return { kind: "after", sibling: resolveRef(readId(after)) };
    }

    const changes: AgentApprovalTreeChange[] = [];
    const moved = new Set<string>();
    const renamed = new Set<string>();
    for (const entry of entries) {
      const { op, data } = entry;
      if (op === "create") {
        const { tempId, title } = entry;
        const nodeType = readOwn(data, "nodeType");
        if (
          nodeType !== "folder" &&
          nodeType !== "scene" &&
          nodeType !== "note"
        )
          return unsupported;
        const synopsis = readOwn(data, "synopsis") ?? null;
        if (synopsis !== null && typeof synopsis !== "string")
          return unsupported;
        const parent = parentRef(readOwn(data, "parentRef"));
        const position = readPosition(data);
        chars += title.length + (synopsis?.length ?? 0);
        changes.push({
          op,
          tempId,
          nodeType,
          title,
          synopsis,
          parent,
          position,
        });
        continue;
      }

      const nodeId = readId(readOwn(data, "nodeId"));
      if (nodeId.startsWith(TEMP_ID_PREFIX)) return unsupported;
      const before = nodes.get(nodeId);
      if (!before) return unsupported;
      const titleBefore = before.title;
      const node = makeRef(nodeId, titleBefore);
      if (op === "move") {
        const newParentRef = readOwn(data, "newParentRef");
        if (moved.has(nodeId) || newParentRef === nodeId) return unsupported;
        moved.add(nodeId);
        const toParent = parentRef(newParentRef);
        const fromParent =
          before.parentId === null ? null : existingRef(before.parentId);
        const position = readPosition(data);
        changes.push({ op, node, fromParent, toParent, position });
      } else {
        if (renamed.has(nodeId) || typeof titleBefore !== "string")
          return unsupported;
        renamed.add(nodeId);
        const titleAfter = readString(readOwn(data, "title"));
        chars += titleBefore.length + titleAfter.length;
        changes.push({ op, node, titleBefore, titleAfter });
      }
    }

    if (length > MAX_OPS || chars > AGENT_APPROVAL_CARD_MAX_CHARS)
      return { kind: "refused", reason: "request_too_large" };
    return {
      kind: "card",
      card: { layout: "tree", toolName: "apply_ai_tree_plan", changes },
    };
  } catch {
    return unsupported;
  }
}
