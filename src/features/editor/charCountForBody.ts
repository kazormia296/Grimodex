import type { Node as PMNode } from "@tiptap/pm/model";
import {
  isSceneBeatNodeType,
  type SceneBeatJsonNode as PmJsonNode,
} from "@/features/attribution/sceneBeatRanges";

export function rubyBaseText(node: {
  attrs?: Record<string, unknown>;
}): string {
  const base = node.attrs?.base;
  return typeof base === "string" ? base : "";
}

/**
 * ProseMirror JSON から本文文字数を集計する（Editor インスタンス不要）。
 * 既定は帰属集計と同じテキストノードのみ。本文の保存用には親文字も含める。
 */
export function countSceneBodyCharsFromJson(
  json: string | PmJsonNode,
  mode: "textOnly" | "withRubyBase" = "textOnly",
): number {
  const doc =
    typeof json === "string" ? (JSON.parse(json) as PmJsonNode) : json;
  let count = 0;

  function walk(node: PmJsonNode): void {
    if (isSceneBeatNodeType(node.type)) return;
    if (node.type === "ruby") {
      if (mode === "withRubyBase") count += rubyBaseText(node).length;
      return;
    }
    if (node.type === "text") count += node.text?.length ?? 0;
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  }

  walk(doc);
  return count;
}

export function getSceneBodyTextForDisplay(doc: PMNode): string {
  let text = "";
  let hasBlock = false;
  doc.descendants((node) => {
    if (isSceneBeatNodeType(node.type.name)) return false;
    if (node.isBlock) {
      if (hasBlock) text += "\n";
      hasBlock = true;
    }
    if (node.type.name === "ruby") {
      text += rubyBaseText(node);
      return false;
    }
    if (node.isText) text += node.text ?? "";
    return true;
  });
  return text;
}

function countBodyChars(doc: PMNode, includeBlockBreaks: boolean): number {
  let count = 0;
  let hasBlock = false;
  doc.descendants((node) => {
    if (isSceneBeatNodeType(node.type.name)) return false;
    if (includeBlockBreaks && node.isBlock) {
      if (hasBlock) count += 1;
      hasBlock = true;
    }
    if (node.type.name === "ruby") {
      count += rubyBaseText(node).length;
      return false;
    }
    if (node.isText) count += node.text?.length ?? 0;
    return true;
  });
  return count;
}

export function countSceneBodyCharsForDisplay(doc: PMNode): number {
  return countBodyChars(doc, true);
}

/** 保存用。親文字は本文に含め、表示用の段落境界と sceneBeat は数えない。 */
export function countSceneBodyChars(doc: PMNode): number {
  return countBodyChars(doc, false);
}
