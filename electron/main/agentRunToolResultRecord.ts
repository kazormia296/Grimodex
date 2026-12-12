import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { isAgentRunReadRecord as record } from "../shared/agentRunResumeWire.js";
import {
  agentRunToolRecord,
  type AgentRunToolRecord,
} from "../shared/agentRunToolExposure.js";
import {
  alreadyInjectedCodexEntryContent,
  ALREADY_INJECTED_CODEX_ENTRY_SUMMARY,
} from "../shared/readDomain/features/codex/alreadyInjectedEntry.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";

type Result = AgentRunCheckpointV1["conversation"][number]["results"][number];
type Basis = NonNullable<Result["basis"]>;

function rowIds(rows: unknown, key = "id"): string[] | undefined {
  if (!Array.isArray(rows)) return;
  const ids: string[] = [];
  for (const row of rows) {
    if (!record(row) || typeof row[key] !== "string" || !row[key]) return;
    ids.push(row[key]);
  }
  return ids;
}

function sameIds(ids: Set<string>, expected: readonly string[]): boolean {
  return (
    ids.size === new Set(expected).size && expected.every((id) => ids.has(id))
  );
}

function argument(args: unknown, key: string): string {
  const value = record(args) ? args[key] : null;
  return typeof value === "string" || typeof value === "number"
    ? String(value).trim()
    : "";
}

function validBasis(
  rule: AgentRunToolRecord["basis"],
  basis: Basis,
  target: string,
  exposed: Set<string>,
  output: unknown,
  truncated: boolean,
): boolean {
  switch (rule) {
    case "entry_and_details":
      return (
        !!target &&
        basis[0]?.sourceKind === "codex_entry" &&
        basis[0].sourceId === target &&
        basis.every((row) =>
          row?.sourceKind === "codex_entry"
            ? exposed.has(row.sourceId)
            : row?.sourceKind === "codex_detail_definition" ||
              row?.sourceKind === "codex_detail_value",
        )
      );
    case "scene_id":
      return (
        !!target &&
        basis.length === 1 &&
        basis[0]?.sourceKind === "tree_node" &&
        basis[0].sourceId === target &&
        (truncated || (record(output) && output.id === target))
      );
    case "returned_nodes":
    case "chapters_and_scenes": {
      if (!basis.every((row) => row?.sourceKind === "tree_node")) return false;
      if (truncated) return true;
      const rows = rowIds(output);
      if (!rows || !Array.isArray(output)) return false;
      if (rule === "chapters_and_scenes") {
        for (const chapter of output) {
          const scenes = rowIds(chapter.scenes);
          if (!scenes) return false;
          for (const id of scenes) rows.push(id);
        }
      }
      return (
        basis.length === rows.length &&
        sameIds(new Set(basis.map((row) => row.sourceId)), rows)
      );
    }
    case "none":
      return false;
  }
}

export function validToolResultRecord(
  name: string,
  args: unknown,
  result?: Result,
): boolean {
  const rule = agentRunToolRecord(name);
  if (!rule || rule.exposure === "unsupported") return false;
  if (!result) return true;
  const { basis, exposure, content, summary } = result;
  if (
    Object.hasOwn(result, "contentOmitted")
      ? !("omitContent" in rule) ||
        result.contentOmitted !== true ||
        Object.hasOwn(result, "content")
      : typeof content !== "string"
  )
    return false;
  if (
    (rule.exposure !== "none" || Object.hasOwn(result, "exposure")) &&
    !Array.isArray(exposure)
  )
    return false;
  const ids = new Set(exposure?.map((row) => row?.entryId));
  if (
    ids.size !== (exposure?.length ?? 0) ||
    [...ids].some((id) => typeof id !== "string" || !id.trim())
  )
    return false;

  if ("nonemptyInput" in rule && (ids.size || basis?.length)) {
    if (
      rule.nonemptyInput === "tags"
        ? !record(args) || !Array.isArray(args.tags) || !args.tags.length
        : !argument(args, rule.nonemptyInput)
    )
      return false;
  }

  // DR-A3R-29: 切詰め後や採用済みの固定文にも、元の結果の露出が残る。
  const truncated =
    typeof content === "string" &&
    /\.\.\.\[truncated: 元 \d+ tokens\]$/u.test(content);
  const stripped =
    result.isError &&
    result.tokensUsed === 0 &&
    content === `Error: ${summary}` &&
    Object.values(AGENT_RUN_FIXED_TEXT_LOCALES).some(
      ({ staleResult }) => staleResult === summary,
    );
  if ("omitContent" in rule && !result.contentOmitted && !stripped)
    return false;
  const opaque = truncated || stripped;
  if (result.isError && !stripped && rule.exposure !== "none") return false;
  let output: unknown;
  if (
    (basis ||
      (rule.exposure !== "none" && rule.exposure !== "empty_receipt")) &&
    typeof content === "string" &&
    !opaque &&
    (content.startsWith("[") || content.startsWith("{"))
  ) {
    try {
      output = JSON.parse(content);
    } catch {
      return false;
    }
  }
  const target = argument(args, "id");
  if (
    Object.hasOwn(result, "basis") &&
    (result.isError !== false ||
      !Array.isArray(basis) ||
      !basis.length ||
      !validBasis(rule.basis, basis, target, ids, output, truncated))
  )
    return false;

  switch (rule.exposure) {
    case "none":
    case "empty_receipt":
      return !ids.size;
    case "character_id": {
      const id = argument(args, "codexId");
      if (!id) return false;
      if (stripped) return !ids.size || (ids.size === 1 && ids.has(id));
      if (
        content === "Character not found" ||
        (truncated && summary === "Character not found")
      )
        return !ids.size;
      return (
        (truncated ||
          (record(output) && typeof output.character === "string")) &&
        ids.size === 1 &&
        ids.has(id)
      );
    }
    case "entry_children_refs": {
      if (ids.size && (!target || !ids.has(target))) return false;
      if (opaque) return true;
      if (
        !basis &&
        !ids.size &&
        (content === "Entry not found" ||
          content === "No id provided" ||
          (target &&
            summary === ALREADY_INJECTED_CODEX_ENTRY_SUMMARY &&
            content ===
              JSON.stringify(alreadyInjectedCodexEntryContent(target))))
      )
        return true;
      if (
        !record(output) ||
        output.id !== target ||
        !ids.has(target) ||
        !Array.isArray(output.details)
      )
        return false;
      const children = rowIds(output.children);
      if (!children || !children.every((id) => ids.has(id))) return false;
      const sources = basis
        ?.filter((row) => row.sourceKind === "codex_entry")
        .map((row) => row.sourceId);
      if (sources && !sameIds(new Set(sources), [target, ...children]))
        return false;
      // 参照欄の値も露出するが、定義・値の basis の ID は項目 ID ではない。
      const possible = new Set([target, ...children]);
      for (const detail of output.details)
        if (typeof detail?.value === "string") possible.add(detail.value);
      return [...ids].every((id) => possible.has(id));
    }
    case "source_and_results":
    case "returned_entries": {
      if (
        rule.exposure === "source_and_results" &&
        ids.size &&
        !ids.has(target)
      )
        return false;
      if (opaque) return true;
      const rows = rowIds(output);
      if (!rows) return false;
      if (rule.exposure === "source_and_results") {
        if (summary === "Entry not found" || summary === "No id provided")
          return !rows.length && !ids.size;
        if (!target || rows.includes(target)) return false;
        rows.push(target);
      }
      return sameIds(ids, rows);
    }
    case "event_primaries":
    case "event_references": {
      const eventId = argument(args, "eventId");
      if (rule.exposure === "event_references" && !eventId) return false;
      if (opaque) return true;
      if (!record(output)) return false;
      // 主役名と場所名から過去の ID を逆引きしない。ID が出た参加者は全件照合する。
      let names: unknown[];
      let participants: string[] = [];
      if (rule.exposure === "event_primaries") {
        if (!Array.isArray(output.events)) return false;
        names = output.events.map((event) => event?.primaryCharacter);
      } else {
        const rows = rowIds(output.participants, "codexId");
        if (!rows || output.id !== eventId) return false;
        participants = rows;
        names = [output.primaryCharacter, output.location];
      }
      if (names.some((name) => name !== null && typeof name !== "string"))
        return false;
      const visible = names.filter((name) => name !== null);
      return (
        participants.every((id) => ids.has(id)) &&
        ids.size >= new Set(visible).size &&
        ids.size <= new Set(participants).size + visible.length
      );
    }
  }
}
