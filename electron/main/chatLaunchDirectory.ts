import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import path from "node:path";

import {
  overlapsUserCodexHome,
  resolveUserCodexHome,
} from "./codexAppServer/isolatedHome.js";

const fileManagerFiles = new Set([".DS_Store", "desktop.ini", "Thumbs.db"]);
let pending = Promise.resolve();

export function chatLaunchDirectory(baseDir: string): string {
  return path.join(baseDir, "cli-chat-cwd");
}

export async function prepareChatLaunchDirectory(
  baseDir: string,
  userHome = resolveUserCodexHome(),
  stopped?: () => boolean,
): Promise<string> {
  const directory = chatLaunchDirectory(baseDir);
  const current = pending.then(() => prepare(directory, userHome, stopped));
  pending = current.catch(() => undefined);
  await current;
  return directory;
}

async function prepare(
  directory: string,
  userHome: string,
  stopped?: () => boolean,
): Promise<void> {
  try {
    // Claude も同じ場所を退避するので、どちらの起動でも利用者の設定を保護する。
    if (
      (await overlapsUserCodexHome(userHome, directory)) ||
      (await overlapsUserCodexHome(
        path.join(userHome, "config.toml"),
        directory,
      )) ||
      stopped?.()
    ) {
      throw new Error("Chat launch directory unavailable");
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const info = await lstat(directory);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (process.getuid &&
          (info.uid !== process.getuid() ||
            (info.mode & 0o022) !== 0 ||
            (info.mode & 0o100) === 0))
      ) {
        break;
      }
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.every((e) => e.isFile() && fileManagerFiles.has(e.name))) {
        return;
      }
      if (attempt !== 0) break;
      await rename(directory, `${directory}.prev-${randomUUID()}`);
      await mkdir(directory, { mode: 0o700 });
    }
  } catch {
    // 作成・確認の失敗は同じ文で扱う。
  }
  throw new Error("Chat launch directory unavailable");
}
