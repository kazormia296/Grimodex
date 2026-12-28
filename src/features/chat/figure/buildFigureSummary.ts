import {
  CHAT_FIGURE_LIMITS,
  type ChatFigure,
} from "@/../electron/shared/chatFigure";

function comparisonKey(text: string): string {
  // ẞ と ß、語末の ς と σ もそれぞれ同じ表記にする。
  return text.normalize("NFKC").toLowerCase().toUpperCase();
}

export function buildFigureSummary(
  figure: ChatFigure,
  excluded: { ids: ReadonlySet<string>; names: readonly string[] },
  language: "ja" | "en",
): string | null {
  try {
    const names = excluded.names
      .map(comparisonKey)
      .filter((name) => name.trim() !== "");
    function containsExcludedName(text: string): boolean {
      const key = comparisonKey(text);
      return names.some((name) => key.includes(name));
    }

    const ja = language === "ja";
    const separator = ja ? "、" : ", ";
    const visible = new Map<string, string>();
    const items: string[] = [];
    for (const { key, name, codexId } of figure.nodes) {
      if (codexId !== null && excluded.ids.has(codexId)) continue;
      if (containsExcludedName(name)) continue;
      visible.set(key, name);
      const reference =
        codexId !== null
          ? `id: ${codexId}`
          : ja
            ? "作品に無い"
            : "not in the work";
      items.push(`${name} (${reference})`);
    }
    if (!items.length) return null;

    const lines = [
      ja
        ? "## この会話で最後に出した図"
        : "## Last diagram shown in this conversation",
    ];
    if (!containsExcludedName(figure.title)) {
      lines.push(`${ja ? "題" : "Title"}: ${figure.title}`);
    }
    lines.push(`${ja ? "項目" : "Items"}: ${items.join(separator)}`);
    const base = lines.join("\n");

    const links: string[] = [];
    for (const { from, to, direction, label } of figure.edges) {
      const start = visible.get(from);
      const end = visible.get(to);
      if (
        start === undefined ||
        end === undefined ||
        containsExcludedName(label)
      )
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
        return containsExcludedName(summary) ? null : summary;
      }
    }
    return null;
  } catch {
    // 除外を確認できなければ要約を返さない。
    return null;
  }
}
