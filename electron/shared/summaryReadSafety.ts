export function isReadableStoredSummary(
  stored: string | null | undefined,
): boolean {
  if (!stored) return true;
  let node: unknown;
  try {
    node = JSON.parse(stored);
  } catch {
    return true;
  }
  if (!isObject(node) || node.type !== "doc") return true;
  return isReadableNode(node, null);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReadableNode(node: unknown, parent: string | null): boolean {
  if (!isObject(node)) return false;
  const { type } = node;
  const allowed =
    (parent === null && type === "doc") ||
    (parent === "doc" && type === "paragraph") ||
    (parent === "paragraph" && type === "hardBreak") ||
    (parent === "paragraph" &&
      type === "text" &&
      typeof node.text === "string");
  if (!allowed) return false;

  return Object.entries(node).every(([key, value]) => {
    switch (key) {
      case "type":
        return true;
      case "text":
        return type === "text";
      case "attrs":
        return isObject(value) && Object.keys(value).length === 0;
      case "content":
        return (
          Array.isArray(value) &&
          value.every((child) => isReadableNode(child, type))
        );
      case "marks":
        return (
          Array.isArray(value) &&
          value.length <= 1 &&
          value.every(
            (mark) => type === "text" && isReadableAuthorshipMark(mark),
          )
        );
      default:
        return false;
    }
  });
}

function isReadableAuthorshipMark(mark: unknown): boolean {
  if (
    !isObject(mark) ||
    Object.keys(mark).length !== 2 ||
    mark.type !== "authorship" ||
    !isObject(mark.attrs)
  )
    return false;
  const { source } = mark.attrs;
  if (source !== "human" && source !== "ai" && source !== "unknown")
    return false;

  return Object.entries(mark.attrs).every(([key, value]) => {
    switch (key) {
      case "source":
        return true;
      case "timestamp":
      case "model":
      case "chatMessageId":
      case "traceId":
      case "toolName":
      case "toolVersion":
        return value === null || typeof value === "string";
      case "manualOverride":
        return typeof value === "boolean";
      case "originalLength":
        return value === null || Number.isSafeInteger(value);
      default:
        return false;
    }
  });
}
