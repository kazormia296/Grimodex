function codexId(attrs: unknown): string | undefined {
  if (!attrs || typeof attrs !== "object" || !("id" in attrs)) return;
  if ("kind" in attrs && attrs.kind !== "codex") return;
  if (typeof attrs.id === "string" && attrs.id) return attrs.id;
}

export function mentionText(
  attrs: unknown,
  visibleNames: ReadonlyMap<string, string>,
): string {
  const id = codexId(attrs);
  const name = id && visibleNames.get(id);
  return name ? `@${name}` : "";
}

export function collectMentionIds(doc: unknown): string[] {
  const stack = [doc];
  const ids = new Set<string>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if ("type" in node && node.type === "ruby") continue;
    if ("type" in node && node.type === "mention") {
      const id = "attrs" in node && codexId(node.attrs);
      if (id) ids.add(id);
    } else if ("content" in node && Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        stack.push(node.content[i]);
      }
    }
  }
  return [...ids];
}
