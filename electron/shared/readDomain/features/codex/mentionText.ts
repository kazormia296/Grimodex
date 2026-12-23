/**
 * 言及が指す先の表示名。項目（codex）の名前と場面（scene）の題は別の表で、
 * 言及の kind で引き分ける（同じ id でも、もう一方の表を流用しない）。
 */
export type MentionNames = {
  readonly codex: ReadonlyMap<string, string>;
  readonly scene: ReadonlyMap<string, string>;
};

type MentionRef = {
  readonly kind: "codex" | "scene";
  readonly id: string;
};

// kind が無いか "codex" は項目、厳密に "scene" は場面。null や未知の値はどの表も引かない。
function mentionRef(attrs: unknown): MentionRef | undefined {
  if (!attrs || typeof attrs !== "object" || !("id" in attrs)) return;
  const kind: MentionRef["kind"] | undefined =
    !("kind" in attrs) || attrs.kind === "codex"
      ? "codex"
      : attrs.kind === "scene"
        ? "scene"
        : undefined;
  if (!kind) return;
  if (typeof attrs.id === "string" && attrs.id) return { kind, id: attrs.id };
}

export function mentionText(attrs: unknown, names: MentionNames): string {
  const ref = mentionRef(attrs);
  if (!ref) return "";
  const name = (ref.kind === "codex" ? names.codex : names.scene).get(ref.id);
  return name ? `@${name}` : "";
}

/** 言及が指す項目と場面の id を、種類ごとに集める（表示順と同じ走査）。 */
export function collectMentionRefs(doc: unknown): {
  codex: string[];
  scene: string[];
} {
  const stack = [doc];
  const codex = new Set<string>();
  const scene = new Set<string>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if ("type" in node && node.type === "ruby") continue;
    if ("type" in node && node.type === "mention") {
      const ref = "attrs" in node ? mentionRef(node.attrs) : undefined;
      if (ref) (ref.kind === "codex" ? codex : scene).add(ref.id);
    } else if ("content" in node && Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        stack.push(node.content[i]);
      }
    }
  }
  return { codex: [...codex], scene: [...scene] };
}

export function collectMentionIds(doc: unknown): string[] {
  return collectMentionRefs(doc).codex;
}
