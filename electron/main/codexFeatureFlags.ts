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
          ? { cwd: location, env: { CODEX_HOME: location } }
          : { cwd: location.cwd, codexHome: location.codexHome }),
      },
      { timeoutMs: 8_000, maxOutputBytes: 64 * 1024 },
    );
  let config = appServer ? [] : execConfig;
  let result = await list(config).catch(() => null);
  if (!result || result.exitCode === null) return [];
  if (result.exitCode !== 0) {
    if (appServer || location.stopped()) return [];
    await location.recheck();
    if (location.stopped()) return [];
    config = [];
    result = await list(config).catch(() => null);
    if (result?.exitCode !== 0) return [];
  }
  const names = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const [name, ...stage] = line.trim().split(/\s+/u);
    const value = stage.pop();
    if (stage.length && (value === "true" || value === "false")) {
      names.add(name);
    }
  }
  const disabled = (appServer ? appServerFeatures : execFeatures)
    .filter((name) => names.has(name))
    .flatMap((name) => ["--disable", name]);
  return [...config, ...disabled];
}
