import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  CLI_CODEX_SETTINGS_UNSUPPORTED,
  CLI_CODEX_SIGN_IN_REQUIRED,
} from "../shared/codexAppProtocol.js";
import {
  chatLaunchDirectory,
  prepareChatLaunchDirectory,
} from "./chatLaunchDirectory.js";
import {
  isolatedCodexHome,
  overlapsUserCodexHome,
  prepareIsolatedCodexHome,
} from "./codexAppServer/isolatedHome.js";
import { isWithinDir } from "./fsScope.js";

const maxBytes = 1024 * 1024;
const maxAuthBytes = 1024 * 1024;

function unavailable(): never {
  throw new Error("Chat launch directory unavailable");
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

async function readConfig(source: string, platform: NodeJS.Platform) {
  if (
    platform === "win32" &&
    (await lstat(path.join(source, "managed_config.toml")).catch(missing))
  )
    unavailable();
  const file = path.join(source, "config.toml");
  const entry = await lstat(file).catch(missing);
  if (!entry) return "";
  const info = entry.isSymbolicLink() ? await stat(file) : entry;
  if (!info.isFile() || info.size > maxBytes) unavailable();
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > maxBytes) unavailable();
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== opened.size) unavailable();
    return new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, offset),
    );
  } finally {
    await handle.close();
  }
}

type Table = Map<string, Table | null>;

function chatSettings(text: string, appModel: string | null) {
  const root: Table = new Map();
  const profileTables = new Set<Table>();
  let model: string | undefined;
  let effort: string | undefined;
  let profile: string | undefined;
  let pos = 0;
  function take(pattern: RegExp) {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    if (match) pos = pattern.lastIndex;
    return match?.[0];
  }
  const spaces = () => take(/[ \t]*/y);
  const lines = () => take(/(?:[ \t\n]+|#[^\n]*)*/y);

  function quoted() {
    const quote = text[pos];
    const multi = text.startsWith(quote.repeat(3), pos);
    const end = multi ? quote.repeat(3) : quote;
    pos += end.length;
    if (multi) take(/\n/y);
    let value = "";
    while (pos < text.length) {
      if (text.startsWith(end, pos)) {
        pos += end.length;
        if (multi) value += take(quote === '"' ? /"{0,2}/y : /'{0,2}/y);
        return value;
      }
      const c = text[pos++];
      if (c === "\n" && !multi) unavailable();
      if (c !== "\\" || quote === "'") {
        value += c;
        continue;
      }
      if (multi && take(/[ \t]*\n[ \t\n]*/y)) continue;
      const hex = take(/u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{2}/y);
      if (hex) value += String.fromCodePoint(parseInt(hex.slice(1), 16));
      else {
        const escape = take(/["\\btnfre]/y) ?? unavailable();
        value += escape === "e" ? "\x1b" : JSON.parse(`"\\${escape}"`);
      }
    }
    return unavailable();
  }

  function skipArray() {
    let depth = 1;
    while (depth) {
      if (take(/#[^\n]*|[^#"'[\]{}]+/y)) continue;
      if (text[pos] === '"' || text[pos] === "'") quoted();
      else if (take(/\{/y)) inlineTable(new Map());
      else if (take(/\[/y)) depth++;
      else if (take(/\]/y)) depth--;
      else unavailable();
    }
  }

  function inlineTable(table: Table) {
    lines();
    while (!take(/\}/y)) {
      assignment(table);
      lines();
      if (take(/,/y)) lines();
      else if (text[pos] !== "}") unavailable();
    }
  }

  function child(parent: Table, name: string, fresh = false): Table {
    const previous = parent.get(name);
    if (previous === null) unavailable();
    if (previous && !fresh) return previous;
    const table: Table = new Map();
    parent.set(name, table);
    if (parent === root.get("profiles") || profileTables.has(parent))
      profileTables.add(table);
    return table;
  }

  function key(table: Table, header = false) {
    for (;;) {
      spaces();
      const raw = take(/[\w-]+|"[^"\\\n]*"|'[^'\n]*'/y) ?? unavailable();
      const name = raw[0] === '"' || raw[0] === "'" ? raw.slice(1, -1) : raw;
      if (table === root.get("model_providers") && name === "openai")
        unavailable();
      spaces();
      const dotted = take(/\./y);
      if (header && table !== root) setting(table, name);
      if (!header && dotted) setting(table, name);
      if (!dotted) return { table, name };
      table = child(table, name);
    }
  }

  function assignment(parent: Table) {
    const { table, name } = key(parent);
    if (table.has(name) || !take(/=/y)) unavailable();
    spaces();
    let value: string | undefined;
    if (take(/\{/y)) {
      if (
        (table === root && name === "profiles") ||
        table === root.get("profiles")
      )
        unavailable();
      inlineTable(child(table, name));
    } else {
      table.set(name, null);
      if (text[pos] === '"' || text[pos] === "'") value = quoted();
      else if (take(/\[/y)) skipArray();
      else if (!take(/[^\s#"'[\]{},=]+(?:[ \t]+\d\d:\d\d[^\s#"'[\]{},=]*)?/y))
        unavailable();
    }
    setting(table, name, value);
  }

  function setting(table: Table, name: string, value?: string) {
    if (table !== root && !profileTables.has(table)) return;
    if (
      name === "openai_base_url" ||
      name === "chatgpt_base_url" ||
      (name === "model_provider" && value !== "openai") ||
      (name === "cli_auth_credentials_store" && value !== "file")
    )
      unavailable();
    if (table !== root) return;
    if (name === "profile") profile = value ?? unavailable();
    if (name === "model" && !appModel) {
      if (!value || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value))
        unavailable();
      model = value;
    }
    if (name === "model_reasoning_effort") {
      if (!value || !/^[a-z]{1,32}$/.test(value)) unavailable();
      effort = value;
    }
  }

  let current = root;
  lines();
  while (pos < text.length) {
    const header = take(/\[\[?/y);
    if (header) {
      const { table, name } = key(root, true);
      const array = header === "[[";
      if (!take(array ? /\]\]/y : /\]/y)) unavailable();
      current = child(table, name, array);
    } else assignment(current);
    if (take(/[ \t]*(?:#[^\n]*)?(?:\n|$)/y) === undefined) unavailable();
    lines();
  }
  if (profile !== undefined && !root.get("profiles")?.get(profile))
    unavailable();
  return { model, effort };
}

/** 承認の前に行う、設定の読込と拒否。読んだ設定か、拒否の識別子を返す。 */
export async function readCodexChatSettings(
  baseDir: string | undefined,
  source: string,
  platform: NodeJS.Platform,
  model: string | null,
  stopped: () => boolean,
) {
  if (!baseDir || !path.isAbsolute(baseDir)) return;
  try {
    const text = await readConfig(source, platform);
    if (stopped()) return;
    return chatSettings(text.replaceAll("\r\n", "\n"), model);
  } catch {
    return CLI_CODEX_SETTINGS_UNSUPPORTED;
  }
}

async function userAuthMissing(source: string) {
  return !(await lstat(path.join(source, "auth.json")).catch(missing));
}

export async function checkCodexAppChat(
  baseDir: string,
  source: string,
  platform: NodeJS.Platform,
  model: string | null,
  stopped: () => boolean,
) {
  const settings = await readCodexChatSettings(
    baseDir,
    source,
    platform,
    model,
    stopped,
  );
  if (typeof settings === "string") return settings;
  if (!settings) unavailable();
  return (await userAuthMissing(source)) ? CLI_CODEX_SIGN_IN_REQUIRED : null;
}

/**
 * 承認の後に行う、起動場所と隔離 home の準備（認証の写しを含む）。
 * 設定は承認の前に読んだ値を使う。
 */
export async function prepareCodexChatLocation(
  baseDir: string | undefined,
  source: string,
  settings: NonNullable<ReturnType<typeof chatSettings>>,
  stopped: () => boolean,
) {
  if (!baseDir || !path.isAbsolute(baseDir)) return;
  const [base, user] = await Promise.all(
    [baseDir, source].map(
      async (dir) => (await realpath(dir).catch(missing)) ?? dir,
    ),
  );
  if (
    stopped() ||
    isWithinDir(user, base) ||
    isWithinDir(isolatedCodexHome(base), user) ||
    isWithinDir(chatLaunchDirectory(base), user)
  )
    return;
  if (
    (await overlapsUserCodexHome(source, isolatedCodexHome(baseDir))) ||
    stopped()
  )
    return;
  const cwd = await prepareChatLaunchDirectory(baseDir, source, stopped);
  if (stopped()) return;
  const codexHome = await prepareIsolatedCodexHome({
    codexHomeDir: isolatedCodexHome(baseDir),
    sourceCodexHomeDir: source,
    maxAuthJsonBytes: maxAuthBytes,
  });
  if (stopped()) return;
  const auth = await lstat(path.join(codexHome, "auth.json")).catch(missing);
  if (!auth) {
    if (await userAuthMissing(source)) return CLI_CODEX_SIGN_IN_REQUIRED;
    return;
  }
  if (!auth.isFile()) return;
  return { ...settings, location: { cwd, codexHome } };
}
