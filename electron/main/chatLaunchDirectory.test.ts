import { mkdirSync, renameSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareChatLaunchDirectory } from "./chatLaunchDirectory.js";

vi.mock("node:fs/promises", { spy: true });

const unavailable = /^Chat launch directory unavailable$/u;

describe("prepareChatLaunchDirectory", () => {
  let base: string;
  let cwd: string;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "grimodex-chat-"));
    cwd = path.join(base, "cli-chat-cwd");
    return () => rm(base, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  async function previous() {
    return (await readdir(base))
      .filter((name) => name.startsWith("cli-chat-cwd.prev-"))
      .map((name) => path.join(base, name));
  }

  it("同じ場所を作成して再利用する", async () => {
    await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
    const info = await lstat(cwd);
    expect(info.isDirectory()).toBe(true);
    if (process.getuid) expect(info.mode & 0o777).toBe(0o700);
    const names = [".DS_Store", "desktop.ini", "Thumbs.db"];
    for (const name of names) await writeFile(path.join(cwd, name), "data");
    await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
    expect(await previous()).toEqual([]);
    expect((await readdir(cwd)).sort()).toEqual(names.sort());
  });

  it.each(["sample.txt", path.join("a", "b", "sample.txt"), ".sample"])(
    "起動場所を作り直す: %s",
    async (name) => {
      const file = path.join(cwd, name);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, "data");
      await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
      expect(await readdir(cwd)).toEqual([]);
      if (process.getuid) expect((await lstat(cwd)).mode & 0o777).toBe(0o700);
      const dirs = await previous();
      expect(dirs).toHaveLength(1);
      expect(await readFile(path.join(dirs[0], name), "utf8")).toBe("data");
    },
  );

  it("続けて作り直した場所をそれぞれ残す", async () => {
    await mkdir(cwd, { mode: 0o700 });
    for (const data of ["first", "second"]) {
      await writeFile(path.join(cwd, "sample.txt"), data);
      await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
    }
    const contents = await Promise.all(
      (await previous()).map((dir) =>
        readFile(path.join(dir, "sample.txt"), "utf8"),
      ),
    );
    expect(contents.sort()).toEqual(["first", "second"]);
  });

  it("同時に準備する場合も一度だけ作り直す", async () => {
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(path.join(cwd, "sample.txt"), "data");
    await expect(
      Promise.all([
        prepareChatLaunchDirectory(base),
        prepareChatLaunchDirectory(base),
      ]),
    ).resolves.toEqual([cwd, cwd]);
    expect(await readdir(cwd)).toEqual([]);
    expect(await previous()).toHaveLength(1);
  });

  it("同名のディレクトリは通常のファイルと区別する", async () => {
    await mkdir(path.join(cwd, "desktop.ini"), {
      recursive: true,
      mode: 0o700,
    });
    await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
    expect(await readdir(cwd)).toEqual([]);
    const [dir] = await previous();
    const info = await lstat(path.join(dir, "desktop.ini"));
    expect(info.isDirectory()).toBe(true);
  });

  it.each([".", "Thumbs.db"])("リンクの場合: %s", async (name) => {
    const target = path.join(base, "target");
    if (name !== ".") await mkdir(cwd, { mode: 0o700 });
    if (name !== "." && process.platform !== "win32") {
      await writeFile(target, "data");
      await symlink(target, path.join(cwd, name));
    } else {
      await mkdir(target, { mode: 0o700 });
      await symlink(target, path.join(cwd, name), "junction");
    }
    if (name === ".") {
      await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(
        unavailable,
      );
      expect((await lstat(cwd)).isSymbolicLink()).toBe(true);
      expect(await previous()).toEqual([]);
    } else {
      await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
      expect(await readdir(cwd)).toEqual([]);
      const [dir] = await previous();
      expect((await lstat(path.join(dir, name))).isSymbolicLink()).toBe(true);
    }
  });

  it.skipIf(!process.getuid).each([
    ["0755", 0o755],
    ["0744", 0o744],
    ["0720", 0o720],
    ["0702", 0o702],
  ])(
    "group・other に権限がある既存の場所は 0700 に絞って使う: %s",
    async (_label, mode) => {
      await mkdir(cwd);
      await chmod(cwd, mode);
      await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
      expect((await lstat(cwd)).mode & 0o777).toBe(0o700);
      expect(await previous()).toEqual([]);
      await writeFile(path.join(cwd, "sample.txt"), "data");
      await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
      expect(await readdir(cwd)).toEqual([]);
      expect((await lstat(cwd)).mode & 0o777).toBe(0o700);
      expect(await previous()).toHaveLength(1);
    },
  );

  it.skipIf(!process.getuid)("所有者を照合する", async () => {
    await mkdir(cwd, { mode: 0o700 });
    const uid = (await lstat(cwd)).uid;
    const getuid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(
        unavailable,
      );
      await writeFile(path.join(cwd, "sample.txt"), "data");
      await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(
        unavailable,
      );
      expect(await previous()).toEqual([]);
    } finally {
      getuid.mockRestore();
    }
  });

  it.skipIf(!process.getuid || process.getuid() === 0)(
    "所有者の実行の権限が無い空の場所は固定文で断る",
    async () => {
      await mkdir(cwd, { mode: 0o700 });
      await chmod(cwd, 0o600);
      try {
        await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(
          unavailable,
        );
        expect(await previous()).toEqual([]);
        expect((await lstat(cwd)).mode & 0o777).toBe(0o600);
      } finally {
        await chmod(cwd, 0o700);
      }
    },
  );

  it("作成できない場合の例外は固定文にする", async () => {
    await writeFile(cwd, "data");
    await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(unavailable);
    expect(await previous()).toEqual([]);
    expect(await readFile(cwd, "utf8")).toBe("data");
  });

  it("名前の変更に失敗した後も準備できる", async () => {
    await mkdir(cwd, { mode: 0o700 });
    const file = path.join(cwd, "sample.txt");
    await writeFile(file, "data");
    vi.mocked(rename).mockRejectedValueOnce(new Error(cwd));
    await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(unavailable);
    expect(rename).toHaveBeenCalledOnce();
    expect(await readFile(file, "utf8")).toBe("data");
    expect(await previous()).toEqual([]);
    await expect(prepareChatLaunchDirectory(base)).resolves.toBe(cwd);
  });

  it("作り直す場所が既にある場合は固定文の例外にする", async () => {
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(path.join(cwd, "sample.txt"), "data");
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      renameSync(from, to);
      await mkdir(cwd, { mode: 0o700 });
    });
    await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(unavailable);
    const [dir] = await previous();
    expect(await readFile(path.join(dir, "sample.txt"), "utf8")).toBe("data");
  });

  it("作り直した場所を再確認する", async () => {
    await mkdir(cwd, { mode: 0o700 });
    await writeFile(path.join(cwd, "sample.txt"), "data");
    vi.mocked(mkdir)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        mkdirSync(cwd, { mode: 0o700 });
        await writeFile(path.join(cwd, "other.txt"), "other");
      });
    await expect(prepareChatLaunchDirectory(base)).rejects.toThrow(unavailable);
    expect(await previous()).toHaveLength(1);
    expect(await readdir(cwd)).toEqual(["other.txt"]);
  });
});
