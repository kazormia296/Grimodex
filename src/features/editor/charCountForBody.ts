import type { Node as PMNode } from "@tiptap/pm/model";
import { isSceneBeatNodeType } from "@/features/attribution/sceneBeatRanges";

interface PmJsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: PmJsonNode[];
}

/**
 * ProseMirror JSON から本文文字数を集計する（Editor インスタンス不要）。
 * sceneBeat 内テキストは countSceneBodyChars と同様に除外し、ルビは親文字を数える。
 */
export function countSceneBodyCharsFromJson(json: string | PmJsonNode): number {
  const doc =
    typeof json === "string" ? (JSON.parse(json) as PmJsonNode) : json;
  let count = 0;

  function walk(node: PmJsonNode, parentType: string | null): void {
    if (isSceneBeatNodeType(node.type)) return;
    if (node.type === "text" && parentType !== "sceneBeat") {
      count += node.text?.length ?? 0;
    }
    if (node.type === "ruby" && typeof node.attrs?.base === "string") {
      count += node.attrs.base.length;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        walk(child, node.type ?? null);
      }
    }
  }

  walk(doc, null);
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
      text += String(node.attrs.base ?? "");
      return false;
    }
    if (node.isText) text += node.text ?? "";
    return true;
  });
  return text;
}

export function countSceneBodyCharsForDisplay(doc: PMNode): number {
  let count = 0;
  let hasBlock = false;
  doc.descendants((node) => {
    if (isSceneBeatNodeType(node.type.name)) return false;
    if (node.isBlock) {
      if (hasBlock) count += 1;
      hasBlock = true;
    }
    if (node.type.name === "ruby") {
      count += String(node.attrs.base ?? "").length;
      return false;
    }
    if (node.isText) count += node.text?.length ?? 0;
    return true;
  });
  return count;
}

/**
 * ProseMirror ドキュメントの本文文字数を集計する。
 * sceneBeat 内テキストは除外し、generatedProseBlock 内のテキストと、ルビの親文字は含める。
 * 設計書: Beat はプロンプトであって本文ではない（§「本文文字数カウント」）。
 */
export function countSceneBodyChars(doc: PMNode): number {
  let count = 0;
  doc.descendants((node, _pos, parent) => {
    if (node.type.name === "sceneBeat") {
      return false; // サブツリーをスキップ
    }
    if (node.isText && parent?.type.name !== "sceneBeat") {
      count += node.text?.length ?? 0;
    }
    if (node.type.name === "ruby") {
      count += String(node.attrs.base ?? "").length;
    }
    return true;
  });
  return count;
}
