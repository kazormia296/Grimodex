import {
  CHAT_FIGURE_LIMITS,
  type ChatFigure,
} from "@/../electron/shared/chatFigure";

const ignored = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu;

function comparisonKey(text: string): string {
  // 結合文字は空白等を除いてから正規化し、正規化で生じた空白も除く。
  return text
    .replace(ignored, "")
    .normalize("NFKC")
    .replace(ignored, "")
    .toLowerCase()
    .toUpperCase();
}

type ReferenceRange = { start: number; end: number };

export function buildFigureSummary(
  figure: ChatFigure,
  excluded: { ids: ReadonlySet<string>; names: readonly string[] },
  language: "ja" | "en",
): string | null {
  try {
    const names = [...excluded.names];
    const candidates = [];
    for (const node of figure.nodes) {
      const { codexId } = node;
      if (codexId !== null && typeof codexId !== "string") return null;
      if (codexId !== null && excluded.ids.has(codexId)) {
        names.push(node.name);
      } else {
        candidates.push(node);
      }
    }
    const nameKeys = names.map(comparisonKey).filter(Boolean);
    const idKeys = [...excluded.ids].map(comparisonKey).filter(Boolean);
    function containsExcluded(text: string, references: ReferenceRange[] = []) {
      const key = comparisonKey(text);
      if (nameKeys.some((name) => key.includes(name))) return true;
      for (const id of idKeys) {
        let at = key.indexOf(id);
        while (at !== -1) {
          // 許可した参照の中だけで完結する一致は、本文の ID と区別する。
          const inReference = references.some(
            ({ start, end }) => start <= at && at + id.length <= end,
          );
          if (!inReference) return true;
          at = key.indexOf(id, at + 1);
        }
      }
      return false;
    }

    const ja = language === "ja";
    const separator = ja ? "、" : ", ";
    const lines = [
      ja
        ? "## この会話で最後に出した図"
        : "## Last diagram shown in this conversation",
    ];
    if (!containsExcluded(figure.title)) {
      lines.push(`${ja ? "題" : "Title"}: ${figure.title}`);
    }
    let base = `${lines.join("\n")}\n${ja ? "項目" : "Items"}: `;
    const references: ReferenceRange[] = [];
    const visible = new Map<string, string>();
    for (const { key, name, codexId } of candidates) {
      if (containsExcluded(name)) continue;
      if (visible.size) base += separator;
      visible.set(key, name);
      base += `${name} (`;
      if (codexId !== null) {
        const reference = `id: ${codexId}`;
        if (idKeys.length) {
          const start = comparisonKey(base).length;
          const end = start + comparisonKey(reference).length;
          references.push({ start, end });
        }
        base += reference;
      } else {
        base += ja ? "作品に無い" : "not in the work";
      }
      base += ")";
    }
    if (!visible.size) return null;

    const links: string[] = [];
    for (const { from, to, direction, label } of figure.edges) {
      const start = visible.get(from);
      const end = visible.get(to);
      if (start === undefined || end === undefined || containsExcluded(label))
        continue;
      const symbol = direction === "forward" ? "→" : "—";
      links.push(
        `${start} ${symbol} ${end}${ja ? `「${label}」` : ` “${label}”`}`,
      );
    }

    // 省略数に除外した線を含めず、末尾の表示も字数に含める。
    for (let count = links.length; count >= 0; count--) {
      const shown = links.slice(0, count);
      const more = links.length - count;
      if (more) shown.push(ja ? `ほか${more}本` : `${more} more`);
      const summary = shown.length
        ? `${base}\n${ja ? "線" : "Links"}: ${shown.join(separator)}`
        : base;
      if ([...summary].length <= CHAT_FIGURE_LIMITS.summaryChars) {
        return containsExcluded(summary, references) ? null : summary;
      }
    }
    return null;
  } catch {
    // 除外を確認できなければ要約を返さない。
    return null;
  }
}
