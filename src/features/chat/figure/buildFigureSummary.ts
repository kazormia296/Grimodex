import {
  CHAT_FIGURE_LIMITS,
  type ChatFigure,
} from "@/../electron/shared/chatFigure";

const ignored = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu;
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function comparisonKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().toUpperCase();
}

export function compactKey(text: string): string {
  return text
    .replace(ignored, "")
    .normalize("NFKC")
    .replace(ignored, "")
    .toLowerCase()
    .toUpperCase();
}

type ReferenceRange = { start: number; end: number };

function matchesOutside(
  key: string,
  values: string[],
  ranges: ReferenceRange[],
): boolean {
  for (const value of values) {
    let at = key.indexOf(value);
    while (at !== -1) {
      const allowed = ranges.some(
        ({ start, end }) => start <= at && at + value.length <= end,
      );
      if (!allowed) return true;
      at = key.indexOf(value, at + 1);
    }
  }
  return false;
}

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
    const ids = [...excluded.ids];
    const hasContent = (key: string) => key.replace(ignored, "") !== "";
    // 許可した参照の範囲は、照合に使う鍵ごとに記録する。
    const comparisons = [comparisonKey, compactKey].map((toKey) => ({
      toKey,
      nameKeys: names.map(toKey).filter(hasContent),
      idKeys: ids.map(toKey).filter(hasContent),
      references: [] as ReferenceRange[],
      uuidRanges: [] as ReferenceRange[],
    }));
    function containsExcluded(text: string, inSummary = false) {
      for (const comparison of comparisons) {
        const { toKey, nameKeys, idKeys, references, uuidRanges } = comparison;
        const key = toKey(text);
        if (
          matchesOutside(key, nameKeys, inSummary ? uuidRanges : []) ||
          matchesOutside(key, idKeys, inSummary ? references : [])
        )
          return true;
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
    const visible = new Map<string, string>();
    for (const { key, name, codexId } of candidates) {
      if (containsExcluded(name)) continue;
      if (visible.size) base += separator;
      visible.set(key, name);
      base += `${name} (`;
      if (codexId !== null) {
        const reference = `id: ${codexId}`;
        const uuid = uuidPattern.test(codexId);
        for (const comparison of comparisons) {
          const { toKey, idKeys, nameKeys } = comparison;
          if (!idKeys.length && !(uuid && nameKeys.length)) continue;
          const start = toKey(base).length;
          const end = start + toKey(reference).length;
          if (idKeys.length) comparison.references.push({ start, end });
          // 除外名の照合では「id: 」を含めず、ASCII の UUID 値だけを外す。
          if (uuid)
            comparison.uuidRanges.push({ start: end - codexId.length, end });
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
        return containsExcluded(summary, true) ? null : summary;
      }
    }
    return null;
  } catch {
    // 除外を確認できなければ要約を返さない。
    return null;
  }
}
