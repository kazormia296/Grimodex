import { getTextBetween, getTextSerializersFromSchema } from "@tiptap/core";
import type { TextSerializer } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { replaceMentionSpansInHtml } from "@/../electron/shared/readDomain/lib/codexMentionSpans";
import { visibleCodexForAi } from "./codexHiddenFromAi";

/** 同じ文脈の言及をまとめて判定し、対象の全場面で見せられる名前だけを採る。 */
export async function visibleMentionNames(
  ids: readonly string[],
  entries: readonly { id: string; name: string }[],
  projectId: string | null,
  sceneIds: readonly (string | null)[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.length) return names;
  const unique = [...new Set(ids)];
  const allowed = new Set(unique);
  try {
    for (const sceneId of sceneIds.length ? sceneIds : [null]) {
      const visible = await visibleCodexForAi(unique, { projectId, sceneId });
      const current = new Set(visible.ids);
      for (const id of allowed) if (!current.has(id)) allowed.delete(id);
    }
  } catch {
    return names;
  }
  for (const { id, name } of entries) if (allowed.has(id)) names.set(id, name);
  return names;
}

export function intentForAi(
  intent: string,
  names: ReadonlyMap<string, string>,
): string {
  return replaceMentionSpansInHtml(
    intent,
    (id) => codexMentionText(id ?? "", names),
    { dropSemanticLinks: true },
  );
}

/**
 * 本文の言及（@ メンション）が Codex を指すか。`kind` を持たない言及は codex とみなす
 * （CodexMentionExtension の既定と同じ）。
 */
export function isCodexMentionAttrs(
  attrs: Record<string, unknown> | undefined,
): boolean {
  return (attrs?.kind ?? "codex") === "codex";
}

/** 文書の中の Codex の言及の id（出現順、重複なし）。 */
export function codexMentionIds(root: ProseMirrorNode): string[] {
  const ids = new Set<string>();
  root.descendants((node) => {
    if (
      node.type.name === "mention" &&
      isCodexMentionAttrs(node.attrs) &&
      node.attrs.id != null
    ) {
      ids.add(String(node.attrs.id));
    }
    return true;
  });
  return [...ids];
}

/**
 * Codex の言及 1 つの文字。`names` に無い id（AI に見せない項目、または今の名前を確かめられない項目）は
 * 空文字にする。名前は `names`（今の名前）だけを使い、言及に保存された label は使わない。
 */
export function codexMentionText(
  id: string,
  names: ReadonlyMap<string, string>,
): string {
  const name = names.get(id);
  return name ? `@${name}` : "";
}

/**
 * 文書の本文のテキスト。`editor.getText()` と同じ規則（区切りは "\n\n"）で、Codex の言及の文字を
 * `codexMentionText` に、ルビの文字を元の語だけに差し替える。ほかの言及と本文は既定の出力のまま。
 */
export function sceneTextWithCodexMentions(
  doc: ProseMirrorNode,
  names: ReadonlyMap<string, string>,
): string {
  const serializers = getTextSerializersFromSchema(doc.type.schema);
  const defaultMention: TextSerializer | undefined = serializers.mention;
  return getTextBetween(
    doc,
    { from: 0, to: doc.content.size },
    {
      blockSeparator: "\n\n",
      textSerializers: {
        ...serializers,
        // ルビは元の語だけ（読みは送らない）。本文の読み取り（storedBodyLeafText）と同じ規則。
        ruby: (props) => String(props.node.attrs.base ?? ""),
        mention: (props) => {
          if (!isCodexMentionAttrs(props.node.attrs))
            return defaultMention?.(props) ?? "";
          const id = props.node.attrs.id;
          return codexMentionText(id == null ? "" : String(id), names);
        },
      },
    },
  );
}

/**
 * 文書の [from, to) の範囲にある Codex の言及の id（出現順、重複なし）。
 * `doc.textBetween(from, to, …)` が読む leaf と同じ範囲を見る。
 */
export function codexMentionIdsBetween(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): string[] {
  const ids = new Set<string>();
  doc.nodesBetween(from, to, (node) => {
    if (
      node.type.name === "mention" &&
      isCodexMentionAttrs(node.attrs) &&
      node.attrs.id != null
    ) {
      ids.add(String(node.attrs.id));
    }
    return true;
  });
  return [...ids];
}

/**
 * `doc.textBetween` の leaf の文字を、AI へ送る形で決める。ルビは元の語だけ（読みは送らない）。
 * Codex の言及は `names` の今の名前（無い id は空文字）。ほかの leaf は `other` のまま。
 * 位置の計算には使わず、送る文だけに使う。
 */
export function codexLeafTextForAi(
  other: string,
  names: ReadonlyMap<string, string>,
): (leaf: ProseMirrorNode) => string {
  return (leaf) => {
    if (leaf.type.name === "ruby") return String(leaf.attrs.base ?? "");
    if (leaf.type.name === "mention" && isCodexMentionAttrs(leaf.attrs)) {
      const id = leaf.attrs.id;
      return codexMentionText(id == null ? "" : String(id), names);
    }
    return other;
  };
}
