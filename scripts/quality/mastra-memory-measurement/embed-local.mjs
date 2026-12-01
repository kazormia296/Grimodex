import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

const fixtures = {
  ja: {
    directory: "ruri-v3-30m",
    text: "港町の時計が朝六時を告げる。灯台の鍵を預かった澪は、正午に石橋を渡り、夕方に青い扉を開けた。",
    dimension: 256,
  },
  en: {
    directory: "bge-small-en-v15",
    text: "At dawn the harbor clock rang. After crossing the stone bridge at noon, Mira unlocked the blue door before sunset.",
    dimension: 384,
  },
};

export async function measureEmbedding(
  backend,
  workspace,
  language,
  now = () => performance.now(),
) {
  const { text, dimension } = fixtures[language];
  const texts = [text];
  const inputSha256 = createHash("sha256")
    .update(JSON.stringify([language, texts]))
    .digest("hex");
  const warm = [];
  let firstMs;
  let modelId;
  for (let index = 0; index <= 20; index++) {
    const executionId = `mp10-embed-${language}-${index}`;
    async function append(events) {
      const rows = events.map(([eventType, payload]) => ({
        executionId,
        eventId: `${executionId}-${eventType}`,
        operationId: executionId,
        parentExecutionId: null,
        pathId: "memory_embedding",
        eventType,
        timestamp: Date.now(),
        payload: { captureState: "complete", ...payload },
      }));
      const receipt = JSON.parse(
        await backend.aiAuditAppendBatch(workspace, "default-project", rows),
      );
      if (receipt.insertedCount !== rows.length)
        throw new Error("EMBED_AUDIT_INCOMPLETE");
    }

    await append([
      ["execution.started"],
      [
        "request.prepared",
        // GDX-AI-AUDIT-001: 入力そのものを残す。Native は inputSha256 を照合する。
        {
          credentialsExcluded: true,
          request: { language, texts, inputSha256 },
        },
      ],
    ]);
    await append([["request.dispatched"]]);
    let elapsed;
    let result;
    try {
      const start = now();
      const raw = await backend.memoryEmbedTexts(language, texts, {
        expectedWorkspacePath: workspace,
        projectId: "default-project",
        executionId,
        operationId: executionId,
        parentExecutionId: null,
      });
      elapsed = now() - start;
      result = JSON.parse(raw);
      if (
        typeof result?.modelId !== "string" ||
        !result.modelId ||
        (index > 0 && modelId !== result.modelId) ||
        result.dimension !== dimension ||
        !Array.isArray(result.vectors) ||
        result.vectors.length !== 1 ||
        !Array.isArray(result.vectors[0]) ||
        result.vectors[0].length !== dimension ||
        !result.vectors[0].every(Number.isFinite)
      ) {
        throw new Error("MEMORY_EMBED_INVALID_RESPONSE");
      }
      modelId = result.modelId;
    } catch (error) {
      await append([["execution.failed"]]);
      throw error;
    }
    await append([
      ["response.completed", { response: result }],
      ["execution.succeeded"],
    ]);
    if (index === 0) firstMs = elapsed;
    else warm.push(elapsed);
  }

  warm.sort((a, b) => a - b);
  const round = (ms) => Number(ms.toFixed(2));
  return {
    language,
    modelId,
    dimension,
    chars: [...text].length,
    nWarm: warm.length,
    firstMs: round(firstMs),
    warmP50Ms: round((warm[9] + warm[10]) / 2),
    warmP95Ms: round(warm[18]),
  };
}

if (import.meta.main) {
  const repo = path.resolve(import.meta.dirname, "../../..");
  const [models, ...extra] = process.argv.slice(2);
  if (extra.length)
    throw new Error("usage: node embed-local.mjs [installed-models-directory]");
  const { Backend } = createRequire(import.meta.url)(
    path.join(repo, "electron/native/grimodex-node/grimodex-node.node"),
  );
  const root = await mkdtemp(path.join(tmpdir(), "grimodex-mp10-embed-"));
  let backend;
  try {
    const app = path.join(root, "app");
    await mkdir(app);
    await writeFile(
      path.join(app, "global-settings.json"),
      JSON.stringify({
        recentWorkspaces: [],
        lastActiveWorkspace: null,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 100,
        showLauncherOnStartup: false,
        userPreferences: { "data.autoBackup": "false" },
      }),
    );
    let resources = path.join(repo, "src-tauri/resources/semantic");
    if (models) {
      // Only these two entries are visible in the disposable app data. Native
      // checks the installed-model sidecar exactly as it does in the app.
      const installed = path.join(app, "models");
      await mkdir(installed);
      for (const { directory } of Object.values(fixtures)) {
        await symlink(
          path.resolve(models, directory),
          path.join(installed, directory),
          "junction",
        );
      }
      resources = path.join(root, "no-bundled-models");
    }
    backend = new Backend(app, resources);
    const workspace = path.join(root, "workspace");
    await backend.openWorkspace(workspace);
    const scope = await realpath(workspace);
    for (const language of Object.keys(fixtures)) {
      try {
        const sample = await measureEmbedding(backend, scope, language);
        process.stdout.write(JSON.stringify(sample) + "\n");
      } catch (error) {
        if (!error.message.includes("MEMORY_EMBED_MODEL_UNAVAILABLE"))
          throw error;
        process.stdout.write(
          JSON.stringify({
            language,
            error: "MEMORY_EMBED_MODEL_UNAVAILABLE",
          }) + "\n",
        );
        process.exitCode = 1;
      }
    }
  } finally {
    if (backend) {
      const receipt = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      assert.equal(
        receipt.status,
        "closed",
        "EMBED_MEASUREMENT_WORKSPACE_NOT_CLOSED",
      );
    }
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 50,
    });
  }
}
