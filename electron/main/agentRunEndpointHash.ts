import { createHash } from "node:crypto";

export function normalizeEndpointUrl(
  raw: string,
): { endpoint: string; hasQuery: boolean; hasFragment: boolean } | undefined {
  const url = URL.parse(raw);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return undefined;

  // Rust は送信パスを文字列連結する前にベース URL 全体の末尾のスラッシュを除く。
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") end -= 1;
  const parts =
    /^\s*https?:\/\/[^\s/\\?#]+([/\\][^?#]*)?(\?[^#]*)?(#.*)?$/is.exec(
      raw.slice(0, end),
    );
  if (!parts) return undefined;
  const [, path = "", query, fragment] = parts;

  // 資格情報（userinfo）と query・fragment の値は除く。query は `?key=` のような資格情報を含みうる
  // （含めると、key の差し替えだけで接続先が変わったと判定し、資格情報由来の値も保存する）。
  // 限界：query の値だけで deployment を切り替える接続先（api-version など）の差は検出できない（DR-A3-31）。
  return {
    endpoint: url.origin + path,
    hasQuery: query !== undefined,
    hasFragment: fragment !== undefined,
  };
}

export function computeEndpointHash({
  providerId,
  endpointUrl,
}: {
  providerId: string;
  endpointUrl: string | null;
}): string | undefined {
  const normalized =
    endpointUrl === null
      ? { endpoint: null, hasQuery: false, hasFragment: false }
      : normalizeEndpointUrl(endpointUrl);
  if (!normalized) return undefined;

  // API の形式は含めない（接続先ではなく、実効の種別は設定と model から決まり Rust の規則の複製になるため）。
  // 限界：同じ接続先・同じ model での API 形式の切替は検出しない。
  return createHash("sha256")
    .update(JSON.stringify({ providerId, ...normalized }))
    .digest("hex");
}
