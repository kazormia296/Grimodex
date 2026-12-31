export interface SceneBeatJsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: SceneBeatJsonNode[];
}

export function isSceneBeatNodeType(type: string | undefined): boolean {
  return type === "sceneBeat";
}

function sceneBeatNodeSize(node: SceneBeatJsonNode): number {
  if (node.type === "text") return node.text?.length ?? 0;
  if (
    node.type === "ruby" ||
    node.type === "mention" ||
    node.type === "hardBreak" ||
    node.type === "horizontalRule" ||
    node.type === "sceneBreak" ||
    node.type === "image"
  ) {
    return 1;
  }
  if (node.type === "doc") {
    return (node.content ?? []).reduce(
      (size, child) => size + sceneBeatNodeSize(child),
      0,
    );
  }
  return (
    (node.content ?? []).reduce(
      (size, child) => size + sceneBeatNodeSize(child),
      0,
    ) + 2
  );
}

export function sceneBeatRanges(content: string): [number, number][] {
  try {
    const root = JSON.parse(content) as SceneBeatJsonNode;
    const ranges: [number, number][] = [];
    const visit = (node: SceneBeatJsonNode, pos: number): void => {
      const size = sceneBeatNodeSize(node);
      if (isSceneBeatNodeType(node.type)) {
        ranges.push([pos + 1, pos + size - 1]);
      }
      let childPos = pos + (node.type === "doc" ? 0 : 1);
      for (const child of node.content ?? []) {
        visit(child, childPos);
        childPos += sceneBeatNodeSize(child);
      }
    };
    visit(root, 0);
    return ranges;
  } catch {
    return [];
  }
}
