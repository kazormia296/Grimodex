import {
  countDoc,
  parseDoc,
  type AuthorshipCounts,
} from "./authorshipCount.js";

type Frame = {
  source: "human" | "ai" | "unknown" | "unmarked";
  model?: string;
};
const unmarked: Frame = { source: "unmarked" };
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decode(text: string): string {
  return text.replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g,
    (_, decimal: string, hex: string, name: string) => {
      if (name) return entities[name];
      const n = decimal ? Number(decimal) : parseInt(hex, 16);
      return String.fromCodePoint(
        n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? 0xfffd : n,
      );
    },
  );
}

const skipSpace = (text: string) => text.replace(/^\p{White_Space}+/u, "");

function startTag(rest: string) {
  let source: string | undefined;
  let model: string | undefined;
  let dataType: string | undefined;
  while ((rest = skipSpace(rest))) {
    if (rest.startsWith(">") || rest.startsWith("/>")) {
      return {
        rest: rest.slice(rest[0] === ">" ? 1 : 2),
        source,
        model,
        dataType,
      };
    }
    if (rest.startsWith("/")) {
      rest = rest.slice(1);
      continue;
    }
    const [, name, equals] =
      /^([^\p{White_Space}=/>]*)(\p{White_Space}*=\p{White_Space}*)?/u.exec(
        rest,
      )!;
    rest = rest.slice(name.length + (equals?.length ?? 0));
    let value = "";
    if (equals) {
      const quoted = rest[0] === '"' || rest[0] === "'";
      const end = quoted
        ? rest.indexOf(rest[0], 1)
        : /^[^\p{White_Space}>]*/u.exec(rest)![0].length;
      if (end < 0) return;
      value = rest.slice(Number(quoted), end);
      rest = rest.slice(end + Number(quoted));
    }
    if (/^data-authorship$/i.test(name)) source ??= value;
    if (/^model$/i.test(name)) model ??= value;
    if (/^data-type$/i.test(name)) dataType ??= value;
  }
}

export function countHtml(
  html: string,
  includeSceneBeatMarks = false,
): AuthorshipCounts {
  const counts: AuthorshipCounts = {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: 0,
    aiByModel: Object.create(null) as Record<string, number>,
  };
  const frames: Frame[] = [];
  let sceneBeatDepth = 0;
  while (html) {
    const frame = frames.at(-1) ?? unmarked;
    if (html.startsWith("<!--")) {
      const end = html.indexOf("-->", 4);
      if (end < 0) break;
      html = html.slice(end + 3);
      continue;
    }
    const tag = /^<(\/?)([a-z][a-z0-9-]*)/i.exec(html);
    const span = tag?.[2].toLowerCase() === "span";
    if (tag?.[1] === "") {
      const token = startTag(html.slice(tag[0].length));
      if (!token) break;
      if (token.dataType === "scene-beat") {
        if (!includeSceneBeatMarks) {
          const close = /<\/div\s*>/i.exec(token.rest);
          html = close ? token.rest.slice(close.index + close[0].length) : "";
          continue;
        }
        sceneBeatDepth++;
      }
      if (span) {
        const source = decode(token.source ?? "");
        if (source === "ai") {
          const model = decode(token.model ?? "") || "__unknown_model__";
          frames.push({ source, model });
        } else if (source === "human" || source === "unknown") {
          frames.push({ source });
        } else {
          frames.push(token.source === undefined ? frame : unmarked);
        }
      }
      html = token.rest;
    } else if (tag || html.startsWith("<!") || html.startsWith("<?")) {
      const end = html.indexOf(">", tag?.[0].length ?? 2);
      if (end < 0) break;
      if (span) frames.pop();
      if (tag?.[2].toLowerCase() === "div" && sceneBeatDepth > 0)
        sceneBeatDepth--;
      html = html.slice(end + 1);
    } else {
      const end = html.indexOf("<", 1);
      const text = end < 0 ? html : html.slice(0, end);
      const length = decode(text).length;
      if (sceneBeatDepth === 0 || includeSceneBeatMarks)
        counts[frame.source] += length;
      if ((sceneBeatDepth === 0 || includeSceneBeatMarks) && frame.model)
        counts.aiByModel[frame.model] =
          (counts.aiByModel[frame.model] ?? 0) + length;
      html = html.slice(text.length);
    }
  }
  return counts;
}

export function countJsonHtmlOrPlain(text: string): AuthorshipCounts {
  const doc = parseDoc(text);
  if (doc) return countDoc(doc);
  return skipSpace(text).startsWith("<")
    ? countHtml(text)
    : { human: 0, ai: 0, unknown: 0, unmarked: text.length, aiByModel: {} };
}
