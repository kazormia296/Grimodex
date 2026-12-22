import type { CliProcessRunner } from "./cliAi.js";

const appServerFeatures = ["view_image"];
const execFeatures = [
  ...appServerFeatures,
  "apps",
  "hooks",
  "multi_agent",
  "plugins",
  "remote_plugin",
  "skill_mcp_dependency_install",
];

const execConfig = [
  "project_doc_max_bytes=0",
  "developer_instructions=",
  "notify=[]",
  "skills.include_instructions=false",
].flatMap((setting) => ["-c", setting]);

// 機能の一覧を確かめられない時の断り。画面の文は、この識別子から作る。
export const CODEX_FEATURES_UNVERIFIED = "CLI_CODEX_FEATURES_UNVERIFIED";

export async function codexFeatureFlags(
  runner: CliProcessRunner,
  executable: string,
  location:
    | string
    | {
        cwd: string;
        codexHome: string;
        stopped: () => boolean;
        recheck: () => Promise<unknown>;
        signal?: AbortSignal;
        forceKillAfterMs?: number;
      },
): Promise<string[]> {
  const appServer = typeof location === "string";
  const list = async (config: string[]) =>
    runner.run(
      {
        kind: "codex",
        executable,
        args: ["features", "list", ...config],
        ...(appServer
          ? { cwd: location, codexHome: location }
          : { cwd: location.cwd, codexHome: location.codexHome }),
      },
      {
        timeoutMs: 8_000,
        maxOutputBytes: 64 * 1024,
        ...(appServer
          ? {}
          : {
              signal: location.signal,
              forceKillAfterMs: location.forceKillAfterMs,
            }),
      },
    );
  // 停止中の失敗は、呼び出し側が起動を止めるので断りにしない。
  // それ以外で一覧を確かめられなければ、どの機能を止めるか決められないので断る。
  const unverified = (): [] => {
    if (typeof location !== "string" && location.stopped()) return [];
    throw new Error(CODEX_FEATURES_UNVERIFIED);
  };
  let config = appServer ? [] : execConfig;
  let result = await list(config).catch(() => null);
  if (!result || result.exitCode === null) return unverified();
  if (result.exitCode !== 0) {
    if (appServer) return unverified();
    if (location.stopped()) return [];
    await location.recheck();
    if (location.stopped()) return [];
    config = [];
    result = await list(config).catch(() => null);
    if (result?.exitCode !== 0) return unverified();
  }
  const names = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const [name, ...stage] = line.trim().split(/\s+/u);
    const value = stage.pop();
    if (stage.length && (value === "true" || value === "false")) {
      names.add(name);
    }
  }
  // 行が一つも読めなければ、どの機能を止めるか決められないので断る（停止中は [] のまま）。
  if (names.size === 0) return unverified();
  const disabled = (appServer ? appServerFeatures : execFeatures)
    .filter((name) => names.has(name))
    .flatMap((name) => ["--disable", name]);
  return [...config, ...disabled];
}
