import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isWithinDir } from "../fsScope.js";

const MAX_AUTH_JSON_BYTES = 1024 * 1024;
const NOT_ISOLATED_MESSAGE =
  "Grimodex Codex home must be isolated from the user home";
const MAX_PATH_HOPS = 40;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export const GRIMODEX_CODEX_CONFIG = `approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
project_doc_max_bytes = 0

[features]
apps = false
hooks = false
multi_agent = false
plugins = false
remote_plugin = false
shell_tool = false
skill_mcp_dependency_install = false
unified_exec = false
`;

function isMissing(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "ENOENT"
  );
}

async function assertRegularOrMissing(candidate: string): Promise<void> {
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`Refusing unsafe Codex home file: ${candidate}`);
    }
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
  }
}

async function writePrivateFile(
  destination: string,
  contents: string | Buffer,
): Promise<void> {
  await assertRegularOrMissing(destination);
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, contents, {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
    await chmod(temporary, PRIVATE_FILE_MODE);
    try {
      await rename(temporary, destination);
    } catch (cause) {
      // Windows cannot atomically replace an existing file. The destination
      // was verified above and this directory is private to Grimodex.
      if (
        typeof cause !== "object" ||
        cause === null ||
        !("code" in cause) ||
        (cause.code !== "EEXIST" && cause.code !== "EPERM")
      ) {
        throw cause;
      }
      await assertRegularOrMissing(destination);
      await rm(destination, { force: true });
      await rename(temporary, destination);
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function removePrivateFileIfPresent(candidate: string): Promise<void> {
  await assertRegularOrMissing(candidate);
  await rm(candidate, { force: true });
}

function normalizeHome(candidate: string, name: string): string {
  const trimmed = candidate.trim();
  if (trimmed === "" || trimmed.includes("\0")) {
    throw new Error(`${name} is invalid`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new Error(`${name} must be absolute`);
  }
  return path.resolve(trimmed);
}

export function resolveUserCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const configured = env.CODEX_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(homeDir, ".codex");
}

export function isolatedCodexHome(baseDir: string): string {
  return path.join(baseDir, "codex-app-server");
}

interface Place {
  physical: string;
  chain: string[];
  identity: string | null;
}

function errorCode(cause: unknown): unknown {
  return typeof cause === "object" && cause !== null && "code" in cause
    ? cause.code
    : undefined;
}

function identityOf(info: BigIntStats): string | null {
  return info.ino === 0n ? null : `${info.dev}:${info.ino}`;
}

async function statIfPresent(candidate: string): Promise<BigIntStats | null> {
  try {
    return await stat(candidate, { bigint: true });
  } catch (cause) {
    const code = errorCode(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw cause;
  }
}

async function danglingTarget(candidate: string): Promise<string | null> {
  const info = await lstat(candidate).catch((cause: unknown) => {
    const code = errorCode(cause);
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw cause;
  });
  if (info === null || !info.isSymbolicLink()) return null;
  return path.resolve(path.dirname(candidate), await readlink(candidate));
}

async function locate(candidate: string, hops = 0): Promise<Place> {
  let existing = candidate;
  let info = await statIfPresent(existing);
  while (info === null) {
    const target = await danglingTarget(existing);
    if (target !== null) {
      if (hops >= MAX_PATH_HOPS) throw new Error(NOT_ISOLATED_MESSAGE);
      return locate(
        path.join(target, path.relative(existing, candidate)),
        hops + 1,
      );
    }
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error(NOT_ISOLATED_MESSAGE);
    existing = parent;
    info = await statIfPresent(existing);
  }
  const real = await realpath(existing);
  const chain: string[] = [];
  for (let dir = real; ; dir = path.dirname(dir)) {
    const key = identityOf(await stat(dir, { bigint: true }));
    if (key !== null) chain.push(key);
    if (path.dirname(dir) === dir) break;
  }
  const tail = path.relative(existing, candidate);
  return {
    physical: path.join(real, tail),
    chain,
    identity: tail === "" ? identityOf(info) : null,
  };
}

function sameOrInside(inner: Place, outer: Place): boolean {
  return (
    isWithinDir(outer.physical, inner.physical) ||
    (outer.identity !== null && inner.chain.includes(outer.identity))
  );
}

export async function overlapsUserCodexHome(
  userCodexHome: string,
  candidate: string,
): Promise<boolean> {
  const [user, target] = await Promise.all([
    locate(path.resolve(userCodexHome)),
    locate(path.resolve(candidate)),
  ]);
  return sameOrInside(target, user) || sameOrInside(user, target);
}

const preparations = new Map<string, Promise<string>>();

export interface PrepareIsolatedCodexHomeOptions {
  codexHomeDir: string;
  sourceCodexHomeDir?: string;
  maxAuthJsonBytes?: number;
}

/**
 * Prepares the only Codex home visible to the app-server process. No user
 * config, project trust, plugins, hooks, skills, or MCP declarations cross
 * this boundary; auth.json is the sole synchronized file.
 */
export async function prepareIsolatedCodexHome(
  options: PrepareIsolatedCodexHomeOptions,
): Promise<string> {
  const codexHomeDir = normalizeHome(options.codexHomeDir, "Codex home");
  const sourceCodexHomeDir = normalizeHome(
    options.sourceCodexHomeDir ?? resolveUserCodexHome(),
    "Source Codex home",
  );
  if (codexHomeDir === sourceCodexHomeDir) {
    throw new Error(NOT_ISOLATED_MESSAGE);
  }
  const maxAuthBytes = options.maxAuthJsonBytes ?? MAX_AUTH_JSON_BYTES;

  const prepare = () =>
    prepareHome(codexHomeDir, sourceCodexHomeDir, maxAuthBytes);
  const previous = preparations.get(codexHomeDir) ?? Promise.resolve();
  const current = previous.then(prepare, prepare);
  preparations.set(codexHomeDir, current);
  try {
    return await current;
  } finally {
    if (preparations.get(codexHomeDir) === current)
      preparations.delete(codexHomeDir);
  }
}

/**
 * 利用者側に認証が無いと確かめた後に、隔離 home の認証の写しだけを消す。
 * 利用者側の home は読むだけで変えない。隔離 home が無い時は何も作らない。
 * prepareIsolatedCodexHome と同じ列で直列化する。
 */
export async function removeIsolatedAuthCopy(options: {
  codexHomeDir: string;
  sourceCodexHomeDir: string;
}): Promise<void> {
  const codexHomeDir = normalizeHome(options.codexHomeDir, "Codex home");
  const sourceCodexHomeDir = normalizeHome(
    options.sourceCodexHomeDir,
    "Source Codex home",
  );
  if (codexHomeDir === sourceCodexHomeDir) {
    throw new Error(NOT_ISOLATED_MESSAGE);
  }
  const remove = async (): Promise<string> => {
    if (await overlapsUserCodexHome(sourceCodexHomeDir, codexHomeDir)) {
      throw new Error(NOT_ISOLATED_MESSAGE);
    }
    const home = await lstat(codexHomeDir).catch((cause: unknown) => {
      if (isMissing(cause)) return null;
      throw cause;
    });
    if (home === null) return codexHomeDir;
    if (home.isSymbolicLink() || !home.isDirectory()) {
      throw new Error("Grimodex Codex home is not a private directory");
    }
    // 利用者側に認証が有るなら、写しは次の準備で作り直されるため、ここでは消さない。
    const userAuth = await lstat(
      path.join(sourceCodexHomeDir, "auth.json"),
    ).catch((cause: unknown) => {
      if (isMissing(cause)) return null;
      throw cause;
    });
    if (userAuth !== null) return codexHomeDir;
    await removePrivateFileIfPresent(path.join(codexHomeDir, "auth.json"));
    return codexHomeDir;
  };
  const previous = preparations.get(codexHomeDir) ?? Promise.resolve();
  const current = previous.then(remove, remove);
  preparations.set(codexHomeDir, current);
  try {
    await current;
  } finally {
    if (preparations.get(codexHomeDir) === current) {
      preparations.delete(codexHomeDir);
    }
  }
}

async function prepareHome(
  codexHomeDir: string,
  sourceCodexHomeDir: string,
  maxAuthBytes: number,
) {
  if (await overlapsUserCodexHome(sourceCodexHomeDir, codexHomeDir)) {
    throw new Error(NOT_ISOLATED_MESSAGE);
  }
  await mkdir(codexHomeDir, {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE,
  });
  const homeInfo = await lstat(codexHomeDir);
  if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) {
    throw new Error("Grimodex Codex home is not a private directory");
  }
  await chmod(codexHomeDir, PRIVATE_DIRECTORY_MODE);

  const destinationConfig = path.join(codexHomeDir, "config.toml");
  const [userConfig, home, config] = await Promise.all([
    locate(path.join(sourceCodexHomeDir, "config.toml")),
    locate(codexHomeDir),
    locate(destinationConfig),
  ]);
  // 隔離先への symlink に加え、別のディレクトリにある hardlink も拒否する。
  if (sameOrInside(userConfig, home) || sameOrInside(userConfig, config)) {
    throw new Error(NOT_ISOLATED_MESSAGE);
  }
  await writePrivateFile(destinationConfig, GRIMODEX_CODEX_CONFIG);

  const sourceAuth = path.join(sourceCodexHomeDir, "auth.json");
  const destinationAuth = path.join(codexHomeDir, "auth.json");
  let sourceInfo;
  try {
    sourceInfo = await lstat(sourceAuth);
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
    await removePrivateFileIfPresent(destinationAuth);
    return codexHomeDir;
  }
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) {
    throw new Error("User Codex auth.json is not a regular file");
  }
  if (sourceInfo.size > maxAuthBytes) {
    throw new Error("User Codex auth.json exceeds the size limit");
  }
  const sourceHandle = await open(
    sourceAuth,
    constants.O_RDONLY |
      (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
  );
  let auth: Buffer;
  try {
    const openedInfo = await sourceHandle.stat();
    if (!openedInfo.isFile()) {
      throw new Error("User Codex auth.json is not a regular file");
    }
    if (openedInfo.size > maxAuthBytes) {
      throw new Error("User Codex auth.json exceeds the size limit");
    }
    const buffer = Buffer.allocUnsafe(maxAuthBytes + 1);
    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesRead } = await sourceHandle.read(
        buffer,
        offset,
        buffer.byteLength - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxAuthBytes) {
      throw new Error("User Codex auth.json exceeds the size limit");
    }
    auth = buffer.subarray(0, offset);
  } finally {
    await sourceHandle.close();
  }
  await writePrivateFile(destinationAuth, auth);
  return codexHomeDir;
}
