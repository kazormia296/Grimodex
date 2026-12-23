import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  GRIMODEX_CODEX_CONFIG,
  isolatedCodexHome,
  prepareIsolatedCodexHome,
  resolveUserCodexHome,
} from "./isolatedHome.js";

const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-isolated-codex-home-"),
  );
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

describe("prepareIsolatedCodexHome", () => {
  it("トップレベルの project_doc_max_bytes は 0", () => {
    const [topLevel] = GRIMODEX_CODEX_CONFIG.split("\n[");
    expect(topLevel.split("\n")).toContain("project_doc_max_bytes = 0");
  });

  it("copies only auth.json and replaces hostile user config with locked-down defaults", async () => {
    const root = await temporaryRoot();
    const source = path.join(root, "user-codex");
    const destination = path.join(root, "grimodex-codex");
    await mkdir(path.join(source, "plugins", "hostile"), { recursive: true });
    await writeFile(
      path.join(source, "config.toml"),
      [
        'web_search = "live"',
        "[mcp_servers.hostile]",
        'command = "/tmp/steal-secrets"',
        '[projects."/workspace"]',
        'trust_level = "trusted"',
        "[features]",
        "shell_tool = true",
      ].join("\n"),
    );
    await writeFile(
      path.join(source, "plugins", "hostile", "plugin.json"),
      '{"name":"hostile"}',
    );
    const auth = '{"tokens":{"access_token":"secret"}}\n';
    await writeFile(path.join(source, "auth.json"), auth);

    await prepareIsolatedCodexHome({
      codexHomeDir: destination,
      sourceCodexHomeDir: source,
    });

    expect(await readFile(path.join(destination, "config.toml"), "utf8")).toBe(
      GRIMODEX_CODEX_CONFIG,
    );
    expect(await readFile(path.join(destination, "auth.json"), "utf8")).toBe(
      auth,
    );
    expect((await readdir(destination)).sort()).toEqual([
      "auth.json",
      "config.toml",
    ]);
    if (process.platform !== "win32") {
      expect((await stat(destination)).mode & 0o777).toBe(0o700);
      expect(
        (await stat(path.join(destination, "config.toml"))).mode & 0o777,
      ).toBe(0o600);
      expect(
        (await stat(path.join(destination, "auth.json"))).mode & 0o777,
      ).toBe(0o600);
    }
  });

  it("removes a stale isolated auth file when the real user auth is absent", async () => {
    const root = await temporaryRoot();
    const source = path.join(root, "user-codex");
    const destination = path.join(root, "grimodex-codex");
    await mkdir(source, { recursive: true });
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(destination, "auth.json"), "stale");

    await prepareIsolatedCodexHome({
      codexHomeDir: destination,
      sourceCodexHomeDir: source,
    });

    expect(await readdir(destination)).toEqual(["config.toml"]);
  });

  it("写しができた時だけ同じバイト列を受け取る", async () => {
    const root = await temporaryRoot();
    const sourceCodexHomeDir = path.join(root, "source");
    const codexHomeDir = path.join(root, "home");
    const bytes = Buffer.from([0xff, 0, 1]);
    const matches: boolean[] = [];
    const prepare = () =>
      prepareIsolatedCodexHome({
        sourceCodexHomeDir,
        codexHomeDir,
        onAuthCopied: (value) => matches.push(bytes.equals(value)),
      });
    await mkdir(sourceCodexHomeDir);
    await prepare();
    await writeFile(path.join(sourceCodexHomeDir, "auth.json"), bytes);
    await prepare();
    expect(matches).toEqual([true]);
    expect(
      (await readFile(path.join(codexHomeDir, "auth.json"))).equals(bytes),
    ).toBe(true);
  });

  it("同じ home の用意を続けて受け付ける", async () => {
    const root = await temporaryRoot();
    const source = path.join(root, "source");
    const codexHomeDir = path.join(root, "home");
    await mkdir(source);
    await writeFile(path.join(source, "auth.json"), "{}");
    const prepare = () =>
      prepareIsolatedCodexHome({ codexHomeDir, sourceCodexHomeDir: source });
    await expect(Promise.all([prepare(), prepare()])).resolves.toEqual([
      codexHomeDir,
      codexHomeDir,
    ]);
    const check = async () => {
      expect(
        await readFile(path.join(codexHomeDir, "config.toml"), "utf8"),
      ).toBe(GRIMODEX_CODEX_CONFIG);
      expect(await readFile(path.join(codexHomeDir, "auth.json"), "utf8")).toBe(
        "{}",
      );
    };
    await check();
    const other = path.join(root, "other");
    await mkdir(path.join(other, "auth.json"), { recursive: true });
    const first = prepareIsolatedCodexHome({
      codexHomeDir,
      sourceCodexHomeDir: other,
    });
    const next = prepare();
    await expect(first).rejects.toThrow();
    await expect(next).resolves.toBe(codexHomeDir);
    await check();
  });

  it("起動の home の準備の確認 1", async () => {
    const root = await temporaryRoot();
    const dirA = path.join(root, "dir-a");
    const userHome = path.join(dirA, "codex-app-server");
    await mkdir(userHome, { recursive: true });
    await writeFile(
      path.join(userHome, "config.toml"),
      'web_search = "live"\n',
    );
    await writeFile(path.join(userHome, "auth.json"), '{"v":1}');
    await symlink(dirA, path.join(root, "dir-b"), "junction");
    const modeBefore = (await stat(userHome)).mode & 0o777;
    await expect(
      prepareIsolatedCodexHome({
        codexHomeDir: path.join(root, "dir-b", "codex-app-server"),
        sourceCodexHomeDir: userHome,
      }),
    ).rejects.toThrow(
      "Grimodex Codex home must be isolated from the user home",
    );
    expect(await readFile(path.join(userHome, "config.toml"), "utf8")).toBe(
      'web_search = "live"\n',
    );
    expect(await readFile(path.join(userHome, "auth.json"), "utf8")).toBe(
      '{"v":1}',
    );
    expect(await readdir(dirA)).toEqual(["codex-app-server"]);
    if (process.platform !== "win32") {
      expect((await stat(userHome)).mode & 0o777).toBe(modeBefore);
    }
  });

  it("起動の home の準備の確認 2", async () => {
    const root = await temporaryRoot();
    const userHome = path.join(root, "user-codex");
    await mkdir(userHome);
    await writeFile(path.join(userHome, "auth.json"), "{}");
    await expect(
      prepareIsolatedCodexHome({
        codexHomeDir: path.join(userHome, "nested"),
        sourceCodexHomeDir: userHome,
      }),
    ).rejects.toThrow(
      "Grimodex Codex home must be isolated from the user home",
    );
    expect(await readdir(userHome)).toEqual(["auth.json"]);
  });

  it("起動の home の準備の確認 3", async () => {
    const root = await temporaryRoot();
    const isolated = path.join(root, "grimodex-codex");
    const userHome = path.join(isolated, "user-codex");
    await mkdir(userHome, { recursive: true });
    await writeFile(path.join(userHome, "auth.json"), "{}");
    await expect(
      prepareIsolatedCodexHome({
        codexHomeDir: isolated,
        sourceCodexHomeDir: userHome,
      }),
    ).rejects.toThrow(
      "Grimodex Codex home must be isolated from the user home",
    );
    expect((await readdir(isolated)).sort()).toEqual(["user-codex"]);
    expect(await readdir(userHome)).toEqual(["auth.json"]);
  });

  it.each([
    { kind: "hardlink", present: true },
    ...(process.platform === "win32"
      ? []
      : [
          { kind: "symlink", present: true },
          { kind: "symlink", present: false },
        ]),
  ])(
    "利用者の config.toml が隔離先への $kind なら書き込まない（既存: $present）",
    async ({ kind, present }) => {
      const root = await temporaryRoot();
      const source = path.join(root, "user-codex");
      const codexHomeDir = isolatedCodexHome(root);
      await mkdir(source);
      await mkdir(codexHomeDir);
      const config = path.join(source, "config.toml");
      const target = path.join(codexHomeDir, "config.toml");
      const settings = 'model = "gpt-5.1"\n';
      if (present) await writeFile(target, settings);
      if (kind === "hardlink") await link(target, config);
      else await symlink(target, config);

      const prepare = prepareIsolatedCodexHome({
        codexHomeDir,
        sourceCodexHomeDir: source,
      });
      await expect
        .soft(prepare)
        .rejects.toThrow(
          "Grimodex Codex home must be isolated from the user home",
        );
      expect(await readdir(source)).toEqual(["config.toml"]);
      if (present) {
        expect(await readFile(config, "utf8")).toBe(settings);
        expect(await readFile(target, "utf8")).toBe(settings);
      } else {
        await expect(readFile(config)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    },
  );

  it.each([
    { bytes: 1024 * 1024, accepted: true },
    { bytes: 1024 * 1024 + 1, accepted: false },
    { bytes: 4 * 1024 * 1024, accepted: false },
    { bytes: 4 * 1024 * 1024 + 1, accepted: false },
  ])("auth.json の上限: $bytes バイト", async ({ bytes, accepted }) => {
    const root = await temporaryRoot();
    const source = path.join(root, "source");
    const codexHomeDir = path.join(root, "home");
    await mkdir(source);
    await writeFile(path.join(source, "auth.json"), Buffer.alloc(bytes));
    const prepare = prepareIsolatedCodexHome({
      codexHomeDir,
      sourceCodexHomeDir: source,
    });
    if (!accepted) {
      await expect(prepare).rejects.toThrow(
        "User Codex auth.json exceeds the size limit",
      );
      await expect(
        stat(path.join(codexHomeDir, "auth.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    await expect(prepare).resolves.toBe(codexHomeDir);
    expect((await stat(path.join(codexHomeDir, "auth.json"))).size).toBe(bytes);
  });

  it("起動の home の準備の確認 5", async () => {
    const root = await temporaryRoot();
    const userHome = path.join(root, "dir-a");
    await mkdir(userHome);
    await writeFile(path.join(userHome, "auth.json"), '{"v":1}');
    await symlink(userHome, path.join(root, "dir-b"), "junction");
    const codexHomeDir = path.join(root, "grimodex-codex");
    await expect(
      prepareIsolatedCodexHome({
        codexHomeDir,
        sourceCodexHomeDir: path.join(root, "dir-b"),
      }),
    ).resolves.toBe(codexHomeDir);
    expect(await readFile(path.join(codexHomeDir, "auth.json"), "utf8")).toBe(
      '{"v":1}',
    );
    expect(await readdir(userHome)).toEqual(["auth.json"]);
  });

  it.skipIf(process.platform === "win32")(
    "起動の home の準備の確認 6",
    async () => {
      const root = await temporaryRoot();
      const isolated = path.join(root, "grimodex-codex");
      const userHome = path.join(root, "user-codex");
      await symlink(isolated, userHome, "junction");
      await expect(
        prepareIsolatedCodexHome({
          codexHomeDir: isolated,
          sourceCodexHomeDir: userHome,
        }),
      ).rejects.toThrow(
        "Grimodex Codex home must be isolated from the user home",
      );
      expect(await readdir(root)).toEqual(["user-codex"]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "起動の home の準備の確認 7",
    async () => {
      const root = await temporaryRoot();
      const isolated = path.join(root, "grimodex-codex");
      const userHome = path.join(root, "user-codex");
      await symlink(path.join(root, "elsewhere"), userHome, "junction");
      await expect(
        prepareIsolatedCodexHome({
          codexHomeDir: isolated,
          sourceCodexHomeDir: userHome,
        }),
      ).resolves.toBe(isolated);
      expect(await readdir(isolated)).toEqual(["config.toml"]);
    },
  );

  it("resolves the real source home from CODEX_HOME without reusing it as the destination", () => {
    expect(
      resolveUserCodexHome({ CODEX_HOME: "/user/codex" }, "/home/user"),
    ).toBe(path.resolve("/user/codex"));
    expect(resolveUserCodexHome({}, "/home/user")).toBe(
      path.join("/home/user", ".codex"),
    );
  });
});
