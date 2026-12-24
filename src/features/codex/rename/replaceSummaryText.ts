import { applyReplacementsToString } from "./applyReplacementsToDoc";
import type { FlatSpan } from "./applyReplacementsToDoc";
import { summaryPlain } from "@/../electron/shared/summaryDocument";

type JsonObject = Record<string, unknown>;
type RawJson = typeof JSON & { rawJSON?: (text: string) => unknown };
type TextEntry = {
  node: JsonObject;
  parent: JsonObject | null;
  index: number;
  from: number;
  to: number;
};
type CheckedSpan = {
  from: number;
  to: number;
  first: TextEntry;
  last: TextEntry;
  firstOffset: number;
  lastOffset: number;
};

export class SummaryHeldError extends Error {
  constructor() {
    super("Codex summary rename is held");
    this.name = "SummaryHeldError";
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keepNumber(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (typeof value !== "number") return value;
  const source = context?.source;
  if (source !== undefined) {
    if (String(value) === source) return value;
    const { rawJSON } = JSON as RawJson;
    if (rawJSON) return rawJSON(source);
  }
  throw new Error("Codex summary rename cannot keep a number exactly");
}

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw, keepNumber);
  } catch {
    throw new Error("Codex summary rename cannot read the document");
  }
}

export function replaceSummaryText(
  raw: string,
  spans: readonly FlatSpan[],
  newName: string,
): { value: string; applied: number } {
  const root = parse(raw);
  if (!isObject(root) || root.type !== "doc")
    throw new Error("Codex summary rename requires a document");

  let plain = "";
  const texts: TextEntry[] = [];
  const walk = (
    node: unknown,
    parent: JsonObject | null,
    index: number,
  ): void => {
    if (!isObject(node)) return;
    if (node.type === "text") {
      const text = typeof node.text === "string" ? node.text : "";
      texts.push({
        node,
        parent,
        index,
        from: plain.length,
        to: plain.length + text.length,
      });
      plain += text;
      return;
    }
    if (node.type === "hardBreak") {
      plain += "\n";
      return;
    }
    if (!Array.isArray(node.content)) return;
    node.content.forEach((child, childIndex) => {
      if (childIndex > 0 && node.type !== "paragraph") plain += "\n";
      walk(child, node, childIndex);
    });
  };
  walk(root, null, -1);

  const ordered = [...spans].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < ordered.length; i++) {
    const span = ordered[i]!;
    if (
      !Number.isInteger(span.from) ||
      !Number.isInteger(span.to) ||
      span.from < 0 ||
      span.from >= span.to ||
      span.to > plain.length
    ) {
      throw new Error("Codex summary rename has an invalid range");
    }
    if (i > 0 && ordered[i - 1]!.to > span.from)
      throw new Error("Codex summary rename has overlapping ranges");
    for (const edge of [span.from, span.to]) {
      if (edge > 0 && edge < plain.length) {
        const before = plain.charCodeAt(edge - 1);
        const after = plain.charCodeAt(edge);
        if (
          before >= 0xd800 &&
          before <= 0xdbff &&
          after >= 0xdc00 &&
          after <= 0xdfff
        ) {
          throw new Error("Codex summary rename splits a character");
        }
      }
    }
  }

  const mapped: CheckedSpan[] = [];
  let held = false;
  let invalid = false;
  for (const span of ordered) {
    const parts = texts.filter(
      (entry) => entry.from < span.to && entry.to > span.from,
    );
    const first = parts[0];
    const last = parts.at(-1);
    if (!first || !last || span.from < first.from || span.to > last.to) {
      invalid = true;
      continue;
    }
    const parent = first.parent;
    let contiguous =
      parent !== null &&
      parent.type === "paragraph" &&
      parts.every((part) => part.parent === parent);
    if (contiguous) {
      for (let index = first.index; index <= last.index; index++) {
        const child = (parent!.content as unknown[])[index];
        if (!isObject(child) || child.type !== "text") {
          contiguous = false;
          break;
        }
      }
    }
    if (!contiguous) {
      if (
        parts.some(
          (part) => part.parent !== null && part.parent.type !== "paragraph",
        ) &&
        parts.every((part) => part.parent === parts[0]!.parent)
      )
        held = true;
      else invalid = true;
      continue;
    }
    mapped.push({
      from: span.from,
      to: span.to,
      first,
      last,
      firstOffset: span.from - first.from,
      lastOffset: span.to - last.from,
    });
  }
  if (invalid) throw new Error("Codex summary rename cannot map a range");
  if (held) throw new SummaryHeldError();

  const active = mapped.filter(
    (span) => plain.slice(span.from, span.to) !== newName,
  );
  if (active.length === 0) return { value: raw, applied: 0 };

  const byParent = new Map<JsonObject, CheckedSpan[]>();
  for (const span of active) {
    const parent = span.first.parent!;
    const group = byParent.get(parent) ?? [];
    group.push(span);
    byParent.set(parent, group);
  }

  const replacement = (node: JsonObject, text: string): JsonObject => ({
    ...node,
    text,
  });
  for (const [parent, parentSpans] of byParent) {
    const content = parent.content as unknown[];
    const next: unknown[] = [];
    for (let index = 0; index < content.length; index++) {
      const child = content[index];
      // 元からある空の text は、そのまま残す。
      if (
        !isObject(child) ||
        child.type !== "text" ||
        typeof child.text !== "string" ||
        child.text === ""
      ) {
        next.push(child);
        continue;
      }
      const entry = texts.find(
        (item) =>
          item.node === child && item.parent === parent && item.index === index,
      )!;
      const starts = parentSpans.filter((span) => span.first === entry);
      const ends = parentSpans.filter((span) => span.last === entry);
      const middle = parentSpans.filter(
        (span) =>
          span.first !== entry &&
          span.last !== entry &&
          entry.from >= span.first.from &&
          entry.to <= span.last.to,
      );
      if (starts.length === 0 && ends.length === 0 && middle.length === 0) {
        next.push(child);
        continue;
      }
      const touches = parentSpans.filter(
        (span) =>
          span.first === entry ||
          span.last === entry ||
          (entry.from >= span.first.from && entry.to <= span.last.to),
      );
      if (
        Object.keys(child).length === 2 &&
        Object.hasOwn(child, "type") &&
        Object.hasOwn(child, "text")
      ) {
        let cursor = 0;
        let text = "";
        for (const span of touches) {
          const from = span.first === entry ? span.firstOffset : 0;
          const to = span.last === entry ? span.lastOffset : child.text.length;
          text += child.text.slice(cursor, from);
          if (span.first === entry) text += newName;
          cursor = to;
        }
        text += child.text.slice(cursor);
        if (text.length > 0) next.push({ ...child, text });
        continue;
      }
      let cursor = 0;
      const append = (text: string): void => {
        if (text.length > 0) next.push(replacement(child, text));
      };
      for (const span of touches) {
        const from = span.first === entry ? span.firstOffset : 0;
        const to = span.last === entry ? span.lastOffset : child.text.length;
        append(child.text.slice(cursor, from));
        if (span.first === entry) next.push({ type: "text", text: newName });
        cursor = to;
      }
      append(child.text.slice(cursor));
    }
    parent.content = next;
  }

  const value = JSON.stringify(root);
  if (
    value === undefined ||
    summaryPlain(value) !== applyReplacementsToString(plain, active, newName)
  ) {
    throw new Error("Codex summary rename result did not match");
  }
  return { value, applied: active.length };
}
