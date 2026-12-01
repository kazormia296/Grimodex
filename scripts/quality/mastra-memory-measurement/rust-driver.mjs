import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { promisify } from "node:util";

const root = path.resolve(import.meta.dirname, "../../..");
const driver = "mastra_memory_measurement::local_driver";

// Resolve the executable from this checkout's Cargo build. User input never selects a binary.
export async function buildRustDriver() {
  const { stdout } = await promisify(execFile)(
    "cargo",
    [
      "test",
      "--release",
      "--locked",
      "--manifest-path",
      "electron/native/grimodex-node/Cargo.toml",
      "--lib",
      "--no-run",
      "--message-format=json",
    ],
    { cwd: root, maxBuffer: 64 * 1024 * 1024 },
  );
  const artifacts = stdout
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row))
    .filter(
      (row) =>
        row.reason === "compiler-artifact" &&
        row.target?.name === "grimodex_node" &&
        row.profile?.test === true &&
        row.executable,
    );
  if (artifacts.length !== 1) throw new Error("RUST_DRIVER_UNAVAILABLE");
  const executable = artifacts[0].executable;
  return async (request) => {
    const workdir = await mkdtemp(path.join(tmpdir(), "grimodex-mp10-native-"));
    try {
      return await new Promise((resolve, reject) => {
        // The key and synthetic sample travel only in anonymous pipes. libtest's
        // textual diagnostics may contain response text, so never forward them.
        const child = spawn(
          executable,
          ["--exact", driver, "--ignored", "--nocapture", "--test-threads=1"],
          {
            cwd: workdir,
            timeout: 300_000,
            killSignal: "SIGKILL",
            env: {
              GRIMODEX_LOCAL_MP10: "1",
              ...(process.env.LD_LIBRARY_PATH && {
                LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
              }),
            },
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        const fail = () => reject(new Error("RUST_DRIVER_FAILED"));
        let data = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          data += chunk;
        });
        let ioFailed = false;
        const stop = () => {
          ioFailed = true;
          child.kill("SIGKILL");
        };
        child.on("error", () => {
          ioFailed = true;
        });
        child.stdin.on("error", stop);
        child.once("close", (status) => {
          try {
            const replies = data
              .split("\n")
              .filter((line) => line.startsWith("MP10_RESULT "));
            if (ioFailed || status !== 0 || replies.length !== 1) return fail();
            resolve(JSON.parse(replies[0].slice("MP10_RESULT ".length)));
          } catch {
            fail();
          }
        });
        child.stdin.end(JSON.stringify(request));
      });
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  };
}
