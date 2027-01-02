const SKIPPED = new Set([
  "SCRIPT",
  "STYLE",
  "TEMPLATE",
  "NOSCRIPT",
  "HEAD",
  "RT",
  "RP",
]);
const BLOCKS = new Set(
  (
    "ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION CENTER DD DETAILS DIV DL DT " +
    "FIELDSET FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR " +
    "LEGEND LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TR UL"
  ).split(" "),
);

/**
 * The visible text of an HTML file, one line per block. DOMParser neither runs
 * scripts nor loads resources. Ruby keeps its reading as ｜base《reading》.
 */
export function htmlToLines(html: string): string[] {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  const lines: string[] = [""];
  const append = (text: string): void => {
    lines[lines.length - 1] += text;
  };
  const breakLine = (): void => {
    if (lines.at(-1) !== "") lines.push("");
  };

  function visit(node: Node, preformatted: boolean): void {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.nodeValue ?? "";
      if (preformatted) {
        const parts = text.split("\n");
        append(parts[0]!);
        for (const part of parts.slice(1)) lines.push(part);
        return;
      }
      // HTML collapses ASCII whitespace; U+3000 indentation is the author's.
      let collapsed = text.replace(/[ \t\n\f]+/gu, " ");
      if (/^$| $/u.test(lines.at(-1)!)) {
        collapsed = collapsed.replace(/^ /u, "");
      }
      append(collapsed);
      return;
    }
    if (!(node instanceof Element) || SKIPPED.has(node.tagName)) return;
    if (node.tagName === "BR") {
      lines.push("");
      return;
    }
    if (node.tagName === "RUBY") {
      const reading = [...node.querySelectorAll("rt")]
        .map((rt) => rt.textContent ?? "")
        .join("")
        .replace(/\s+/gu, " ")
        .trim();
      if (reading) append("｜");
      for (const child of node.childNodes) visit(child, preformatted);
      if (reading) append(`《${reading}》`);
      return;
    }
    const block = BLOCKS.has(node.tagName);
    if (block) breakLine();
    for (const child of node.childNodes) {
      visit(child, preformatted || node.tagName === "PRE");
      if (/^T[DH]$/u.test((child as Element).tagName ?? "")) append("\t");
    }
    if (block) breakLine();
  }

  visit(body, false);
  const trimmed = lines.map((line) => line.replace(/[ \t]+$/u, ""));
  while (trimmed.length > 1 && trimmed.at(-1) === "") trimmed.pop();
  return trimmed;
}
