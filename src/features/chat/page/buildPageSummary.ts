import type { ChatPage } from "@/../electron/shared/chatPage";
import type { TreeNodeLite } from "@/features/tree/api";
import { comparisonKey, compactKey } from "../figure/buildFigureSummary";

function decodeCss(text: string) {
  return text.replace(
    /\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\r\n|([\s\S])|$)/giu,
    (escape, hex, char) => {
      if (hex) {
        const point = parseInt(hex, 16);
        if (!point || (point >= 0xd800 && point <= 0xdfff))
          throw new URIError();
        return String.fromCodePoint(point);
      }
      if (escape === "\\") throw new URIError();
      return !char || /[\r\n\f]/.test(char) ? "" : char;
    },
  );
}

function decodeDataUri(uri: string) {
  const comma = uri.indexOf(",");
  if (comma < 0) throw new URIError();
  const header = uri.slice(5, comma).replace(/[ \t\r\n]/g, "");
  const charset = /;charset=([^;]+)/i.exec(header)?.[1];
  if (charset && !/^(utf-?8|us-ascii)$/i.test(charset)) throw new URIError();
  const body = decodeURIComponent(uri.slice(comma + 1));
  if (!/;base64$/i.test(header)) return body;
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(atob(body), (char) => char.charCodeAt(0)),
  );
}

function decodedPageTexts(html: string, embedded = false): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const select = (selector: string) =>
    Document.prototype.querySelectorAll.call(doc, selector);
  const texts = [html];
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
  // コメントや style は DOM の textContent だけでは文字参照が残る。
  const box = doc.createElement("textarea");
  const decoded = new Set(texts);
  for (const text of texts) {
    if (text.includes("&")) {
      box.innerHTML = text.replaceAll("<", "&lt;");
      if (box.textContent.includes("\uFFFD")) throw new URIError();
      decoded.add(box.textContent);
    }
  }
  const uris = new Set<string>();
  for (const text of [...decoded]) {
    const css = decodeCss(text);
    decoded.add(css);
    // 引用符内の括弧や反対側の引用符は URI の一部。
    const urls =
      /"\s*(data:[^"]*)"|'\s*(data:[^']*)'|url\(\s*(data:[^)]*)\)|(\bdata:[^"'<>]*)/gi;
    for (const match of css.replace(/[\t\r\n]/g, "").matchAll(urls)) {
      uris.add(match[1] ?? match[2] ?? match[3] ?? match[4]);
    }
  }
  // 入れ子や大量の埋め込みは、照合処理を広げず全文を見送る。
  if (uris.size > 64 || (embedded && uris.size)) throw new URIError();
  for (const uri of uris) {
    for (const text of decodedPageTexts(decodeDataUri(uri), true))
      decoded.add(text);
  }
  return [...decoded];
}

export function buildPageSummary(
  page: ChatPage,
  revise: boolean,
  nodes: readonly Pick<
    TreeNodeLite,
    "nodeType" | "id" | "title" | "archivedAt" | "contextMode"
  >[],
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
