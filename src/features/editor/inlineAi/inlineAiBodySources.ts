import type { CodexSummarySources } from "@/features/codex/context/codexSummaryLines";

import {
  announceSendExclusions,
  type SendSources,
} from "@/features/ai-context/sendExclusion";
import type { InlineAiContext } from "./inlineAiTypes";

export type InlineMessages = { role: string; content: string }[];
type BodySource = { entryId: string; phaseId: string };
type InlineAiCodexSources = CodexSummarySources & {
  matchedCodexIds?: readonly string[];
  sceneWithout?: (ids: ReadonlySet<string>) => string;
  without?: (ids: ReadonlySet<string>) => InlineAiContext;
};
const sources = new WeakMap<
  object,
  {
    body?: readonly BodySource[];
    codex?: InlineAiCodexSources;
    send?: SendSources<InlineMessages>;
  }
>();

export function bindInlineSendSources(
  first: object,
  codex: CodexSummarySources,
  without: (ids: ReadonlySet<string>) => InlineMessages,
) {
  if (!codex.projectId) return;
  const codexIds = [
    ...new Set([...codex.summaries.keys(), ...(codex.mentionIds ?? [])]),
  ];
  if (!codexIds.length) return;
  sources.set(first, {
    ...sources.get(first),
    send: {
      projectId: codex.projectId,
      sceneId: codex.sceneId,
      summaries: codex,
      codexIds,
      without: (omitted) => without(omitted.codex),
      announce: announceSendExclusions,
    },
  });
}

export function readInlineSendSources(first: object) {
  return sources.get(first)?.send;
}

export function readInlineAiCodexSources(carrier: object) {
  return sources.get(carrier)?.codex;
}

export function setInlineAiCodexSources<T extends object>(
  carrier: T,
  codex: InlineAiCodexSources,
): T {
  sources.set(carrier, { ...sources.get(carrier), codex });
  return carrier;
}

export function readInlineAiBodySources(carrier: object) {
  return sources.get(carrier)?.body;
}

export function addInlineAiBodySources(
  carrier: object,
  ids: readonly BodySource[],
) {
  const record = sources.get(carrier);
  const body = [...(record?.body ?? [])];
  for (const id of ids) {
    if (
      !body.some((p) => p.entryId === id.entryId && p.phaseId === id.phaseId)
    ) {
      body.push(id);
    }
  }
  sources.set(carrier, { ...record, body });
}

export function copyInlineAiSourcesToPrompt(context: object, first: object) {
  const record = sources.get(context);
  if (record) sources.set(first, record);
}

/** 作り直した context のほかの内容は読み直した物なので、本文の出所だけを引き継ぐ。 */
export function inheritInlineAiBodySources(first: unknown, rebuilt: unknown) {
  if (
    !first ||
    typeof first !== "object" ||
    !rebuilt ||
    typeof rebuilt !== "object"
  )
    return;
  const body = readInlineAiBodySources(first);
  if (body) addInlineAiBodySources(rebuilt, body);
}
