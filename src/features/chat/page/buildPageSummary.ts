import type { ChatPage } from "@/../electron/shared/chatPage";
import { storedPageCall } from "./pageMessageText";
import type { captureFigureHistory } from "@/application/chat/chatContextPreparation";
import type { TreeNodeLite } from "@/features/tree/api";
import { parseChatMessageMetadata } from "../chatTypes";
import { comparisonKey, compactKey } from "../figure/buildFigureSummary";

export function lastPage({
  metadata,
  revise,
}: ReturnType<typeof captureFigureHistory>) {
  for (let row = revise?.row ?? metadata.length - 1; row >= 0; row--) {
    const calls = parseChatMessageMetadata(metadata[row]).tool_calls;
    if (Array.isArray(calls)) {
      if (revise) return storedPageCall(calls[revise.index]);
      for (let i = calls.length - 1; i >= 0; i--) {
        const page = storedPageCall(calls[i]);
        if (page !== undefined) return page;
      }
    }
    if (revise) break;
  }
  return null;
}

function decodedPageTexts(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const select = (selector: string) =>
    Document.prototype.querySelectorAll.call(doc, selector);
  const texts: string[] = [];
  const fragments: DocumentFragment[] = [];
  function collect(elements: NodeListOf<Element>) {
    for (const node of elements) {
      const attributes = Reflect.get(Element.prototype, "attributes", node);
      for (const { value } of attributes) if (value) texts.push(value);
      if (node instanceof HTMLTemplateElement) fragments.push(node.content);
    }
  }
  collect(select("*"));
  // 入れ子の template も、ルビを取り除く前にすべて集める。
  for (const fragment of fragments) collect(fragment.querySelectorAll("*"));
  for (const root of [select("head")[0], select("body")[0], ...fragments]) {
    texts.push(root.textContent ?? "");
    for (const node of root.querySelectorAll("rt,rp"))
      Element.prototype.remove.call(node);
    texts.push(root.textContent ?? "");
  }
  return texts;
}

export function buildPageSummary(
  page: ChatPage,
  revise: boolean,
  nodes: readonly TreeNodeLite[],
  entries: readonly { id: string; name: string }[],
  excluded: ReadonlySet<string>,
  names: readonly string[],
  lang: "ja" | "en",
) {
  const blocked = [...excluded, ...names];
  const scenes = new Map<string, string>();
  for (const node of nodes) {
    if (node.nodeType !== "scene") continue;
    if (node.contextMode !== null || node.archivedAt !== null)
      blocked.push(node.title, node.id);
    else scenes.set(node.id, node.title);
  }
  const labels: string[] = [];
  for (const { kind, id } of page.refs) {
    if (excluded.has(id)) return;
    const name =
      kind === "scene"
        ? scenes.get(id)
        : entries.find((entry) => entry.id === id)?.name;
    if (!name || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)) return;
    labels.push(`${name} (id: ${id})`);
  }
  const ja = lang === "ja";
  const lines = [
    ja
      ? "## この会話で最後に出したページ"
      : "## Last page shown in this conversation",
    `${ja ? "題" : "Title"}: ${page.title}`,
    `${ja ? "説明" : "Description"}: ${page.summary}`,
    `${ja ? "参照する項目" : "Referenced items"}: ${labels.join(ja ? "、" : ", ")}`,
  ];
  if (revise)
    lines.push(
      ja ? "直すページのHTML:" : "HTML of the page to revise:",
      page.html,
    );
  const summary = lines.join("\n");
  const texts = [summary];
  if (revise) {
    try {
      texts.push(...decodedPageTexts(page.html));
    } catch {
      return;
    }
  }
  for (const normalize of [comparisonKey, compactKey]) {
    const normalized = texts.map(normalize);
    for (const value of blocked) {
      const key = normalize(value);
      if (key && normalized.some((text) => text.includes(key))) return;
    }
  }
  return summary;
}
