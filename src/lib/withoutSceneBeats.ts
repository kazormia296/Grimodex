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

/** 旧形式の HTML が壊れていて、ビートの終わりを決められない。本文を送らない。 */
export class UnreadableSceneBodyError extends Error {
  constructor() {
    super("unreadable-scene-body");
    this.name = "UnreadableSceneBodyError";
  }
}

/**
 * 保存された本文（ProseMirror JSON か旧形式の HTML）から、読者が読まないビートだけを外す。
 * ビートから生成した本文は残す。ほかの形の本文はそのまま返す。
 * 外した後の文字の位置は元の本文とずれるので、位置は元の doc から求める。
 * ビートの終わりを決められない HTML は UnreadableSceneBodyError で断る。
 */
export async function withoutSceneBeats(content: string): Promise<string> {
  if (/^\s*\{/.test(content)) {
    if (!content.includes("sceneBeat")) return content;
    try {
      return JSON.stringify(strip(JSON.parse(content)));
    } catch {
      return content;
    }
  }
  if (!content.includes("scene-beat")) return content;
  // HTML の読み取りは起動時に読み込まない。
  const { htmlWithoutSceneBeats } =
    await import("@/../electron/shared/readDomain/lib/htmlSceneBeats");
  const html = htmlWithoutSceneBeats(content);
  if (html === null) throw new UnreadableSceneBodyError();
  return html;
}
