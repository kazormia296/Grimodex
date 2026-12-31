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

function decodePercentText(value: string) {
  // 照合用にだけ裸の % を保護する。%XX の列が不正な UTF-8 なら従来どおり見送る。
  return decodeURIComponent(value.replace(/%(?![\da-f]{2})/gi, "%25"));
}

function decodeDataUri(uri: string) {
  const comma = uri.indexOf(",");
  if (comma < 0) throw new URIError();
  const header = uri.slice(5, comma).replace(/[ \t\r\n]/g, "");
  const base64 = /;base64$/i.test(header);
  const svg = /^image\/svg\+xml(?:;|$)/i.test(header);
  if (base64 && !svg && /^(?:image|font|audio|video)\//i.test(header)) return;
  const charset = /;charset=([^;]+)/i.exec(header)?.[1];
  if (charset && !/^(utf-?8|us-ascii)$/i.test(charset)) throw new URIError();
  const raw = uri.slice(comma + 1);
  if (!base64) return decodePercentText(raw);
  const body = decodeURIComponent(raw);
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(atob(body), (char) => char.charCodeAt(0)),
  );
}

function decodeReferences(text: string, box: HTMLTextAreaElement) {
  if (!text.includes("&")) return text;
  box.innerHTML = text.replaceAll("<", "&lt;");
  if (box.textContent.includes("\uFFFD")) throw new URIError();
  return box.textContent;
}

function decodedPageTexts(html: string, sourceUri?: string): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const select = (selector: string) =>
    Document.prototype.querySelectorAll.call(doc, selector);
  const texts = [html];
  const box = doc.createElement("textarea");
  const uris = new Set<string>();
  function collectUrl(url: string) {
    if (/^data:/i.test(url)) uris.add(url);
    else if (url.includes("%")) texts.push(decodePercentText(url));
  }
  function collectUrls(text: string, attribute?: string) {
    const decoded = decodeCss(decodeReferences(text, box)).trim();
    if (attribute === "srcset" || attribute === "imagesrcset") {
      for (const item of decoded.split(/\s+(?:[\d.]+[wx],\s*)?/))
        collectUrl(item);
      return;
    }
    const value = decoded.replace(/[\t\r\n]/g, "");
    const urlAttribute =
      /^(?:href|xlink:href|src|poster|action|formaction|data|cite|background)$/i.test(
        attribute ?? "",
      );
    if (urlAttribute) {
      collectUrl(value);
      return;
    }
    if (
      attribute &&
      attribute !== "style" &&
      /^(?:data:[^,]*,|[a-z][\w+.-]*:\S|\/\/)/i.test(value)
    )
      collectUrl(value);
    // 引用符内の括弧や反対側の引用符は URI の一部。
    for (const match of value.matchAll(
      /"(data:[^",]*,[^"]*)"|'(data:[^',]*,[^']*)'/gi,
    ))
      collectUrl(match[1] ?? match[2]);
    const urls =
      /(?:\burl\(\s*|@import\s*(?=["'])|(?=["'](?:[a-z][\w+.-]*:\S|\/\/)))(?:"([^"]*)"|'([^']*)'|([^)"']+))/gi;
    for (const match of value.matchAll(urls)) {
      const url = (match[1] ?? match[2] ?? match[3]).trim();
      // 引用符で途切れた裸の data URI は部分的に解いても照合できない。
      if (
        match[3] &&
        /^data:/i.test(url) &&
        /["']/.test(value[match.index + match[0].length])
      )
        throw new URIError();
      collectUrl(url);
    }
    for (const match of value.matchAll(
      /\burl\s*=\s*(?:"([^"]*)"|'([^']*)'|(data:[^"']*|[^\s;]+))/gi,
    ))
      collectUrl((match[1] ?? match[2] ?? match[3]).trim());
    // data: が連続しても、カンマを探すのは区間ごとに一度だけ。
    for (const [part] of value.matchAll(/[^\s"'<>()[\]]+/g)) {
      const start = part.search(/data:/i);
      if (start >= 0 && part.includes(",", start + 5))
        collectUrl(part.slice(start));
    }
  }
  const fragments: DocumentFragment[] = [];
  function collect(elements: NodeListOf<Element>) {
    for (const node of elements) {
      const attributes = Reflect.get(Element.prototype, "attributes", node);
      for (const { name, value } of attributes) {
        if (!value) continue;
        texts.push(value);
        collectUrls(value, name);
      }
      if (node.localName === "style") collectUrls(node.textContent ?? "");
      if (node instanceof HTMLTemplateElement) fragments.push(node.content);
    }
  }
  if (sourceUri && /^data:text\/css[;,]/i.test(sourceUri)) collectUrls(html);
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
  const decoded = new Set(texts);
  for (const text of texts) decoded.add(decodeReferences(text, box));
  for (const text of [...decoded]) decoded.add(decodeCss(text));
  for (const text of [...decoded]) {
    const percentDecoded = text.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch (error) {
        // DOM の連結や URI の復号で初めて現れた %XX は元の符号とは限らない。
        if (text === html && !sourceUri) throw error;
        return encoded;
      }
    });
    if (percentDecoded !== text) decoded.add(percentDecoded);
  }
  // 入れ子や大量の埋め込みは、照合処理を広げず全文を見送る。
  if (uris.size > 64 || (sourceUri && uris.size)) throw new URIError();
  for (const uri of uris) {
    const body = decodeDataUri(uri);
    if (body === undefined) continue;
    for (const text of decodedPageTexts(body, uri)) decoded.add(text);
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
  const blockedNames = [...names];
  const blockedIds = [...excluded];
  const scenes = new Map<string, string>();
  for (const node of nodes) {
    if (node.nodeType !== "scene") continue;
    if (node.contextMode !== null || node.archivedAt !== null) {
      blockedNames.push(node.title);
      blockedIds.push(node.id);
    } else scenes.set(node.id, node.title);
  }
  const labels: string[] = [];
  const nameLabels: string[] = [];
  for (const { kind, id } of page.refs) {
    if (excluded.has(id)) return;
    const name =
      kind === "scene"
        ? scenes.get(id)
        : entries.find((entry) => entry.id === id)?.name;
    if (!name || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)) return;
    const label = `${name} (id: ${id})`;
    labels.push(label);
    // 組み立てた参照の UUID だけを除き、本文中の同じ表記は照合する。
    const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id);
    nameLabels.push(uuid ? `${name} (id: )` : label);
  }
  const ja = lang === "ja";
  const format = (items: string[]) =>
    [
      ja
        ? "## この会話で最後に出したページ"
        : "## Last page shown in this conversation",
      `${ja ? "題" : "Title"}: ${page.title}`,
      `${ja ? "説明" : "Description"}: ${page.summary}`,
      `${ja ? "参照する項目" : "Referenced items"}: ${items.join(ja ? "、" : ", ")}`,
      ...(revise
        ? [ja ? "直すページのHTML:" : "HTML of the page to revise:", page.html]
        : []),
    ].join("\n");
  const summary = format(labels);
  const nameSummary = format(nameLabels);
  const texts: string[] = [];
  try {
    if (page.title.includes("&") || page.summary.includes("&")) {
      const doc = new DOMParser().parseFromString("", "text/html");
      const box = doc.createElement("textarea");
      texts.push(
        decodeReferences(page.title, box),
        decodeReferences(page.summary, box),
      );
    }
    for (const text of [page.title, page.summary, ...nameLabels, ...texts])
      if (text.includes("%")) texts.push(decodePercentText(text));
    if (revise) texts.push(...decodedPageTexts(page.html));
  } catch {
    return;
  }
  for (const normalize of [comparisonKey, compactKey]) {
    const decoded = texts.map(normalize);
    function matches(values: string[], source: string) {
      const normalized = normalize(source);
      return values.some((value) => {
        const key = normalize(value);
        return (
          key.trim() &&
          (normalized.includes(key) ||
            decoded.some((text) => text.includes(key)))
        );
      });
    }
    if (matches(blockedNames, nameSummary) || matches(blockedIds, summary))
      return;
  }
  return summary;
}
