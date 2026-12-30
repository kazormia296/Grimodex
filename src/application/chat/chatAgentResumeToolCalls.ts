import { chatToolRecordParams } from "@/../electron/shared/chatDisplayTurn";
import { parseStoredChatPage } from "@/../electron/shared/chatPage";
import { PAGE_SHOWN, SHOW_PAGE } from "@/../electron/shared/chatPageTool";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import { stableJsonStringify } from "@/features/narrative-extraction/source/digest";
import { parseMetadataRecord } from "./chatMessageMetadata";

function isToolCallRecord(value: unknown): value is ToolCallRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { name, params, resultSummary, tokensUsed } = value as Record<
    string,
    unknown
  >;
  return (
    typeof name === "string" &&
    params !== null &&
    typeof params === "object" &&
    !Array.isArray(params) &&
    typeof resultSummary === "string" &&
    typeof tokensUsed === "number"
  );
}

function callKey({ name, params }: ToolCallRecord): string | symbol {
  try {
    return stableJsonStringify([name, params]);
  } catch {
    return Symbol();
  }
}

export function mergeResumeToolCalls(
  rebuilt: readonly ToolCallRecord[],
  metadata: string | null | undefined,
): ToolCallRecord[] {
  const { tool_calls } = parseMetadataRecord(metadata);
  const stored = Array.isArray(tool_calls)
    ? tool_calls.filter(isToolCallRecord).map((call): ToolCallRecord => {
        if (call.name !== SHOW_PAGE) return call;
        const { name, resultSummary, tokensUsed } = call;
        const params = chatToolRecordParams(name, call.params);
        const page =
          resultSummary === PAGE_SHOWN && parseStoredChatPage(call.page);
        return {
          name,
          params,
          resultSummary,
          tokensUsed,
          ...(page && page.title === params.title ? { page } : {}),
        };
      })
    : [];
  if (!stored.length) return [...rebuilt];
  if (!rebuilt.length) return stored;

  const storedKeys = stored.map(callKey);
  const rebuiltKeys = rebuilt.map(callKey);
  // 同じ引数での別の呼び出しも残すため、両方の順序を保てる最多の組を照合する。
  const matches = Array.from(
    { length: stored.length + 1 },
    () => new Uint32Array(rebuilt.length + 1),
  );
  for (let s = stored.length - 1; s >= 0; s--) {
    for (let r = rebuilt.length - 1; r >= 0; r--) {
      matches[s]![r] =
        storedKeys[s] === rebuiltKeys[r]
          ? 1 + matches[s + 1]![r + 1]!
          : Math.max(matches[s + 1]![r]!, matches[s]![r + 1]!);
    }
  }

  const merged: ToolCallRecord[] = [];
  let s = 0;
  let r = 0;
  while (s < stored.length && r < rebuilt.length) {
    if (storedKeys[s] === rebuiltKeys[r]) {
      const original = stored[s++]!;
      const current = rebuilt[r++]!;
      merged.push(
        original.name === SHOW_PAGE && current.resultSummary !== PAGE_SHOWN
          ? current
          : { ...original, resultSummary: current.resultSummary },
      );
    } else if (matches[s + 1]![r]! >= matches[s]![r + 1]!) {
      merged.push(stored[s++]!);
    } else {
      merged.push(rebuilt[r++]!);
    }
  }
  return merged.concat(stored.slice(s), rebuilt.slice(r));
}
