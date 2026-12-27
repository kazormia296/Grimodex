import type { JSONContent } from "@tiptap/core";
import {
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import type { SemanticSearchHit } from "@/features/semantic-search/api";
import { loadSceneContents } from "@/features/tree/api";

interface MentionSpan {
  start: number;
  end: number;
  id: string;
}

// chunker.rs の collect_paragraphs / extract_inline_text と同じ Unicode scalar 座標。
function indexedScene(content: string) {
  const chars: string[] = [];
  const mentions: MentionSpan[] = [];
  let firstParagraph = true;

  function append(value: unknown) {
    if (typeof value !== "string") return;
    for (const char of value.replace(/\r\n?/g, "\n")) chars.push(char);
  }

  function inline(node: JSONContent) {
    switch (node.type) {
      case "text":
        return append(node.text);
      case "hardBreak":
        return append("\n");
      case "ruby":
        return append(node.attrs?.base);
      case "image":
        return append("\uFFFC");
      case "mention": {
        const { id, label } = node.attrs ?? {};
        const start = chars.length;
        chars.push("@");
        append(typeof label === "string" ? label : id);
        if (isCodexMentionAttrs(node.attrs)) {
          mentions.push({
            start,
            end: chars.length,
            id: typeof id === "string" ? id : "",
          });
        }
        return;
      }
      default:
        node.content?.forEach(inline);
    }
  }

  function collect(node: JSONContent) {
    if (node.type === "sceneBeat") return;
    if (node.type === "paragraph") {
      if (!firstParagraph) chars.push("\n");
      firstParagraph = false;
      node.content?.forEach(inline);
    } else {
      node.content?.forEach(collect);
    }
  }

  const doc: JSONContent = JSON.parse(content);
  if (doc.type !== "doc") return;
  collect(doc);
  return { chars, mentions };
}

export async function resolveRecallMentions(
  hits: readonly SemanticSearchHit[],
  resolveNames: (ids: string[]) => Promise<ReadonlyMap<string, string>>,
): Promise<SemanticSearchHit[]> {
  if (!hits.length) return [];
  const contents = await loadSceneContents([
    ...new Set(hits.map((hit) => hit.sceneId)),
  ]);
  const scenes = new Map<string, ReturnType<typeof indexedScene>>();
  for (const [id, content] of contents) {
    try {
      scenes.set(id, indexedScene(content));
    } catch {
      continue;
    }
  }

  const ids = new Set<string>();
  const verified = hits.flatMap((hit) => {
    const scene = scenes.get(hit.sceneId);
    const { charStart: start, charEnd: end } = hit;
    if (
      !scene ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= end ||
      end > scene.chars.length
    )
      return [];
    const chars = scene.chars.slice(start, end);
    if (chars.join("") !== hit.chunkText) return [];
    const replacements = [];
    for (const span of scene.mentions) {
      if (span.end <= start || span.start >= end) continue;
      // 配列の位置は保ち、範囲に収まる言及だけを先頭の位置で置き換える。
      const offset = Math.max(0, span.start - start);
      chars.fill("", offset, span.end - start);
      if (span.id && span.start >= start && span.end <= end) {
        ids.add(span.id);
        replacements.push({ offset, id: span.id });
      }
    }
    return [{ hit, chars, replacements }];
  });

  const names = ids.size
    ? await resolveNames([...ids]).catch(() => null)
    : new Map<string, string>();
  return verified.flatMap(({ hit, chars, replacements }) => {
    for (const { offset, id } of replacements) {
      if (!names) return [];
      chars[offset] = codexMentionText(id, names);
    }
    const chunkText = chars.join("");
    return chunkText.trim() ? [{ ...hit, chunkText }] : [];
  });
}
