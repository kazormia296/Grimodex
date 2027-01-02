import type { JSONContent } from "@tiptap/core";

function strip(node: JSONContent): JSONContent {
  if (!Array.isArray(node?.content)) return node;
  return {
    ...node,
    content: node.content
      .filter((child) => child?.type !== "sceneBeat")
      .map(strip),
  };
}

/**
 * 保存された本文（ProseMirror JSON）から、読者が読まないビートの節だけを外す。
 * ビートから生成した本文は残す。JSON の doc でない本文はそのまま返す。
 * 外した後の文字の位置は元の本文とずれるので、位置は元の doc から求める。
 */
export function withoutSceneBeats(content: string): string {
  if (!content.includes("sceneBeat")) return content;
  try {
    return JSON.stringify(strip(JSON.parse(content)));
  } catch {
    return content;
  }
}
