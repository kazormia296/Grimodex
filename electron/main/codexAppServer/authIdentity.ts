import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

export const TURN_UNAVAILABLE =
  "Codex App Server cannot start this turn right now.";
const MAX_AUTH_JSON_BYTES = 1024 * 1024;

/** 写しの作成と照合で、開いたファイルと読み取り上限を同じ条件で確かめる。 */
export async function readAuthBytes(
  source: string,
  limit = MAX_AUTH_JSON_BYTES,
) {
  const file = path.join(source, "auth.json");
  const check = (info: Stats) => {
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error("User Codex auth.json is not a regular file");
    }
    if (info.size > limit) {
      throw new Error("User Codex auth.json exceeds the size limit");
    }
  };
  const info = await lstat(file).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null;
    throw cause;
  });
  if (!info) return null;
  check(info);
  const handle = await open(
    file,
    constants.O_RDONLY |
      (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
  );
  try {
    check(await handle.stat());
    const buffer = Buffer.allocUnsafe(limit + 1);
    let offset = 0;
    while (offset <= limit) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) return buffer.subarray(0, offset);
      offset += bytesRead;
    }
    throw new Error("User Codex auth.json exceeds the size limit");
  } finally {
    await handle.close();
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accountFields(bytes: Buffer): (string | null)[] | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!record(value)) return null;
  const tokens = record(value.tokens) ? value.tokens : undefined;
  const mode = value.auth_mode;
  const key = value.OPENAI_API_KEY;
  const fields: (string | null)[] = [];
  if (mode === "apikey" && nonempty(key)) {
    fields.push(mode, key);
  } else if (
    mode === "chatgpt" &&
    tokens &&
    nonempty(tokens.account_id) &&
    nonempty(tokens.login_owner_id) &&
    (key == null || nonempty(key))
  ) {
    // ログイン 1 回ごとの識別を組に入れる。token の更新では変わらない欄。
    fields.push(
      mode,
      tokens.account_id,
      key ?? null,
      "tokens.login_owner_id",
      tokens.login_owner_id,
    );
  } else {
    return null;
  }
  for (const [name, user] of [
    ["user_id", value.user_id],
    ["tokens.user_id", tokens?.user_id],
  ] as const) {
    if (user === undefined) continue;
    if (!nonempty(user)) return null;
    fields.push(name, user);
  }
  return fields;
}

export function authIdentity(bytes: Buffer): string {
  const fields = accountFields(bytes);
  const hash = createHash("sha256");
  if (!fields) return hash.update("file:").update(bytes).digest("hex");
  hash.update("account:");
  for (const field of fields) {
    const encoded = JSON.stringify(field);
    hash.update(`${Buffer.byteLength(encoded)}:`).update(encoded);
  }
  return hash.digest("hex");
}

export async function readAuthIdentity(source: string): Promise<string | null> {
  try {
    const bytes = await readAuthBytes(source);
    return bytes && authIdentity(bytes);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    // eslint-disable-next-line preserve-caught-error -- 認証の読み取り例外は外部に渡さない。
    throw new Error(TURN_UNAVAILABLE);
  }
}
