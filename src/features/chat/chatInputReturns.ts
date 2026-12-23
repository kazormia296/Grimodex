import {
  chatInputDraftKey,
  fitsChatInputDraft,
  isChatInputDraftPurged,
  readChatInputDraft,
  writeChatInputDraft,
  type ChatInputDraftContent,
  type ChatInputDraftTarget,
} from "./chatInputDraftStorage";

interface InputReturn extends Partial<ChatInputDraftContent> {
  target: ChatInputDraftTarget;
  purgeIndex: number;
  text: string;
  staged?: { isStored(): boolean; rollback(): void };
}

const returns = new Map<string, InputReturn[]>();
const listeners = new Map<string, Set<() => void>>();

export function resetChatInputReturnsForTests() {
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

type Field = ChatInputDraftContent & { text: string };

/** 欄への取り込みと、閉じる前に同じ順で作る下書き。 */
export function receiveChatInputReturns(input: {
  key: string;
  busy?: boolean;
  phone?: boolean;
  mode?: "pagehide" | "unbound";
  read: () => Field | null;
  write?: (field: Field) => void;
}) {
  const { key, mode } = input;
  const items = returns.get(key);
  if (!items || (input.busy && !mode)) return;
  const available = items.filter(
    (item) => !isChatInputDraftPurged(item.target, item.purgeIndex),
  );
  let field = input.read();
  const remaining: InputReturn[] = [];
  let changed = false;
  for (const item of available) {
    if (!input.phone && item.staged?.isStored()) {
      changed = true;
      continue;
    }
    const doc = item.doc ?? textDraft(item.text).doc;
    const merged: Field = {
      text: field?.text ? `${item.text}\n\n${field.text}` : item.text,
      doc: field
        ? {
            type: "doc",
            content: [...(doc.content ?? []), ...(field.doc.content ?? [])],
          }
        : doc,
      commandId: field?.commandId ?? item.commandId ?? null,
    };
    if ((field || mode) && !fitsChatInputDraft(key, merged)) {
      remaining.push(item);
      continue;
    }
    if (!mode && input.phone) item.staged?.rollback();
    field = merged;
    changed = true;
  }
  if (mode && changed && field) {
    const { target, purgeIndex } = available[0];
    if (
      writeChatInputDraft(key, target, purgeIndex, field, Date.now(), true) !==
      "saved"
    )
      return;
  }
  if (mode === "pagehide") return;
  if (remaining.length) returns.set(key, remaining);
  else returns.delete(key);
  if (changed && field) input.write?.(field);
}

export function flushUnboundChatInputReturns() {
  for (const key of returns.keys()) {
    if (listeners.has(key)) continue;
    receiveChatInputReturns({
      key,
      mode: "unbound",
      read: () => {
        const stored = readChatInputDraft(key);
        return stored && { ...stored, text: "" };
      },
    });
  }
}
