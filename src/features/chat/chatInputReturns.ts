import { registerChatInputReturnFlush } from "@/lib/activeTurnStopRegistry";
import { resolveScopeSessionKey } from "./chatScope";
import {
  chatInputDraftKey,
  fitsChatInputDraft,
  isChatInputDraftPurged,
  readChatInputDraft,
  removeChatInputDraft,
  stageChatInputDraft,
  writeChatInputDraft,
  type ChatInputDraftContent,
  type ChatInputDraftTarget,
} from "./chatInputDraftStorage";

export interface QueueHead {
  doc: ChatInputDraftContent["doc"];
  overflow: boolean;
}

interface InputReturn extends Partial<ChatInputDraftContent> {
  target: ChatInputDraftTarget;
  purgeIndex: number;
  text: string;
  submission?: symbol;
  queueHead?: QueueHead;
  /** 退避稿が置き換える、この欄で最後に保存または復元した版。 */
  replaces?: ChatInputDraftContent;
  staged?: { isStored(): boolean; rollback(): void };
}

export function draftScopeSlot(
  ...args: Parameters<typeof resolveScopeSessionKey>
) {
  const scope = resolveScopeSessionKey(...args);
  return [
    args[0],
    scope.nodeId ?? "",
    scope.codexAnchorId ?? "",
    scope.snippetAnchorId ?? "",
  ].join(":");
}

export function stageReturnedDraft(
  binding: Parameters<typeof stageChatInputDraft>[0],
  content: ChatInputDraftContent,
) {
  const stored = stageChatInputDraft(binding, content);
  if (typeof stored === "string") return;
  return {
    isStored: stored.isStored,
    rollback: () => {
      if (stored.isStored()) removeChatInputDraft(binding.key);
    },
  };
}

const returns = new Map<string, InputReturn[]>();
const listeners = new Map<string, Set<() => void>>();

// 順番待ちは通常の返却稿と違い、閉じる前の保存にも含めない。
const queued = new Map<string, InputReturn>();

export function getQueuedInput(key: string) {
  const item = queued.get(key);
  if (item && !isChatInputDraftPurged(item.target, item.purgeIndex))
    return item;
  queued.delete(key);
}

export function queuedInputReturn(key: string) {
  return getQueuedInput(key)?.text;
}

export function clearQueuedInput(key: string) {
  queued.delete(key);
}

export function returnQueuedInput(
  target: ChatInputDraftTarget,
  purgeIndex: number,
  text: string,
) {
  if (!text || isChatInputDraftPurged(target, purgeIndex)) return;
  const key = chatInputDraftKey(target);
  const previous = queuedInputReturn(key);
  queued.set(key, {
    target,
    purgeIndex,
    text: previous ? `${text}\n\n${previous}` : text,
  });
  listeners.get(key)?.forEach((receive) => receive());
}

export function hasPendingQueueHead() {
  for (const items of returns.values()) {
    if (
      items.some(
        (item) =>
          item.queueHead &&
          !isChatInputDraftPurged(item.target, item.purgeIndex) &&
          !item.staged?.isStored(),
      )
    )
      return true;
  }
  return false;
}

export function resetChatInputReturnsForTests() {
  queued.clear();
  returns.clear();
  listeners.clear();
}

export function subscribeChatInputReturns(key: string, receive: () => void) {
  const bound = listeners.get(key) ?? new Set();
  listeners.set(key, bound);
  bound.add(receive);
  receive();
  return () => {
    bound.delete(receive);
    if (!bound.size) listeners.delete(key);
  };
}

export function putChatInputReturn(item: InputReturn): boolean {
  if (isChatInputDraftPurged(item.target, item.purgeIndex)) return false;
  const key = chatInputDraftKey(item.target);
  const following = getQueuedInput(key);
  if (following && item.queueHead) following.queueHead = item.queueHead;
  const items = returns.get(key) ?? [];
  items.push(item);
  returns.set(key, items);
  listeners.get(key)?.forEach((receive) => receive());
  return true;
}

export function textDraft(text: string): ChatInputDraftContent {
  return {
    doc: {
      type: "doc",
      content: text.split("\n\n").map((value) => ({
        type: "paragraph",
        content: value ? [{ type: "text", text: value }] : [],
      })),
    },
    commandId: null,
  };
}

type Field = ChatInputDraftContent & { text: string; submission?: symbol };

function draftText(node: ChatInputDraftContent["doc"]): string {
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention")
    return `@${node.attrs?.label ?? node.attrs?.id ?? ""}`;
  return (
    node.text ??
    node.content
      ?.map(draftText)
      .join(node.type === "paragraph" ? "" : "\n\n") ??
    ""
  );
}

function prepend(first: Field, rest: Field | null): Field {
  if (!rest) return first;
  return {
    text: rest.text ? `${first.text}\n\n${rest.text}` : first.text,
    doc: {
      type: "doc",
      content: [...(first.doc.content ?? []), ...(rest.doc.content ?? [])],
    },
    commandId: rest.commandId ?? first.commandId,
  };
}

/** 欄への取り込みと、閉じる前に同じ順で作る下書き。 */
export function receiveChatInputReturns(input: {
  key: string;
  busy?: boolean;
  phone?: { ownsDraft: boolean };
  mode?: "pagehide" | "unbound";
  read: () => Field | null;
  write?: (field: Field, head?: QueueHead) => void;
}) {
  const { key, mode } = input;
  const items = returns.get(key);
  if (!items) return;
  // 読込・変換中の一件目も、会話の行を残す判断に必要な容量だけは先に調べる。
  const waiting = input.busy && !mode;
  if (waiting && (input.phone || !items.some((item) => item.queueHead))) return;
  const available = items.filter(
    (item) => !isChatInputDraftPurged(item.target, item.purgeIndex),
  );
  let field = input.read();
  const submission = field?.submission;
  // モバイルの欄にまだ含まれていない保存稿だけを合成の末尾に置く。
  if (
    input.phone &&
    !input.phone.ownsDraft &&
    !available.some((item) => item.staged?.isStored())
  ) {
    const stored = readChatInputDraft(key);
    if (stored) {
      const draft = { ...stored, text: draftText(stored.doc) };
      field = field ? prepend(field, draft) : draft;
    }
  }
  const remaining: InputReturn[] = [];
  let receivedHead: QueueHead | undefined;
  let changed = false;
  for (const item of available) {
    if (!input.phone && item.staged?.isStored()) {
      changed = true;
      continue;
    }
    if (submission && item.submission === submission) {
      changed = true;
      continue;
    }
    const { replaces } = item;
    const included =
      replaces &&
      field &&
      replaces.commandId === field.commandId &&
      JSON.stringify(replaces.doc) === JSON.stringify(field.doc);
    const first = {
      text: item.text,
      doc: item.doc ?? textDraft(item.text).doc,
      commandId: item.commandId ?? null,
    };
    const merged = prepend(first, included ? null : field);
    if ((field || mode || item.queueHead) && !fitsChatInputDraft(key, merged)) {
      // 一件目は保存できなくても欄には全文を出し、会話の行も残す。
      if (item.queueHead) item.queueHead.overflow = true;
      // 後続がなく単独でも上限を超える返却稿は、書きかけを残し、終了を断ったまま空欄を待つ。
      const waitForEmpty =
        item.submission &&
        field &&
        !getQueuedInput(key) &&
        !fitsChatInputDraft(key, first);
      if (!item.queueHead || mode || input.phone || waitForEmpty) {
        remaining.push(item);
        continue;
      }
    }
    if (!mode && input.phone) item.staged?.rollback();
    if (item.queueHead) receivedHead = item.queueHead;
    field = merged;
    changed = true;
  }
  if (waiting) return;
  if (mode && changed && field) {
    const { target, purgeIndex } = available[0];
    if (input.phone && mode === "pagehide") {
      const snapshot = stageChatInputDraft({ key, target, purgeIndex }, field);
      return typeof snapshot === "string" ? undefined : snapshot.rollback;
    }
    if (
      writeChatInputDraft(key, target, purgeIndex, field, Date.now(), true) !==
      "saved"
    )
      return;
  }
  if (mode === "pagehide") return;
  if (remaining.length) returns.set(key, remaining);
  else returns.delete(key);
  if (changed && field) input.write?.(field, receivedHead);
}

export function flushUnboundChatInputReturn(key: string) {
  if (listeners.has(key)) return;
  receiveChatInputReturns({
    key,
    mode: "unbound",
    read: () => {
      const stored = readChatInputDraft(key);
      return stored && { ...stored, text: "" };
    },
  });
}

registerChatInputReturnFlush(() => {
  for (const key of returns.keys()) flushUnboundChatInputReturn(key);
});
