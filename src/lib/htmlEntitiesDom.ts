// markdown-it が切り出した実体参照 1 個だけを扱う（HTML 文字列全体の変換ではない）。
if (typeof document === "undefined") {
  throw new Error("HTML entity decoding requires document");
}

const box = document.createElement("textarea");
const cache = new Map<string, string>();

export function decodeHTML(text: string): string {
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  // DOM に付けない textarea の中は文字としてだけ解析され、script や画像は動かない。
  box.innerHTML = text;
  // value では &#13a; などの CR が LF に正規化される。
  const decoded = box.textContent;
  if (cache.size < 512) cache.set(text, decoded);
  return decoded;
}

export function decodeHTMLStrict(text: string): string {
  const decoded = decodeHTML(text);
  // &ampx; → &x; のような旧名の前方一致を除く。&semi; → ; は完全一致。
  return decoded.length >= 2 && decoded.endsWith(";") ? text : decoded;
}
