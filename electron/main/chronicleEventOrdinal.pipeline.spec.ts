import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import vectors from "../../src/features/chronicle/fixtures/event-append-ordinals.json" with { type: "json" };
import {
  bindCanonicalAuthorityContext,
  dispatchInvoke,
  type CommandArgs,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import type { EventRow } from "../shared/readDomain/features/chronicle/eventRows.js";

// The Native CI job does not build the Scan workspace package's dist exports.
vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);

const addon = resolve(
  __dirname,
  "..",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
type NativeBackend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NativeBackend;
};

// Vitest resolves the renderer alias. Electron's Node-only tsc excludes the renderer tree.
function renderer<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

const { publishCurrentProjectId } = await renderer<{
  publishCurrentProjectId(projectId: string | null): void;
}>("@/application/project/currentProjectAuthority");
const { createProject } = await renderer<{
  createProject(data: { id: string; title: string }): Promise<unknown>;
}>("@/features/project/api");
const { createNode } = await renderer<{
  createNode(data: {
    id: string;
    projectId: string;
    nodeType: "scene";
    title: string;
    sortOrder: string;
  }): Promise<unknown>;
}>("@/features/tree/api");
const { uiCreateEvent } = await renderer<{
  uiCreateEvent(data: {
    title: string;
    startTime: number;
  }): Promise<{ id: string }>;
}>("@/features/agent-writes/event");
const { createEvent, listEvents } = await renderer<{
  createEvent(
    data: { projectId: string; id: string; ordinal: string; startTime: number },
    options: { origin: "import" },
  ): Promise<EventRow>;
  listEvents(projectId: string): Promise<EventRow[]>;
}>("@/features/chronicle/api");
const { createScanImportOperations } = await renderer<{
  createScanImportOperations(): {
    importEvents(
      projectId: string,
      plans: ReturnType<typeof scanEvent>[],
    ): Promise<unknown>;
  };
}>("@/features/import/scan/scanImportOperations");

const legacyVectors = (vectors as [string | null, string[]][]).filter(
  (entry): entry is [string, string[]] =>
    entry[0] !== null && /^a\d{11}0$/.test(entry[0]),
);

function scanEvent(
  projectId: string,
  sceneId: string,
  pass: number,
  order: number,
) {
  return {
    id: `${projectId}-${pass}-${order}`,
    sourceEventId: `source-${order}`,
    sectionId: sceneId,
    sourceSectionId: "source-section",
    sceneId,
    paragraphIds: [],
    entityIds: [],
    title: `Event ${order}`,
    order,
    evidence: [],
  };
}

describe("Chronicle event ordinals through Native", () => {
  let root: string;
  let backend: NativeBackend;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "grimodex-chronicle-ordinals-"));
    backend = new Backend(join(root, "app-data"));
    await backend.openWorkspace(join(root, "workspace"));
    // Vitest supplies the preload transport. The dispatcher and Native writer are live.
    vi.stubGlobal("window", {
      grimodex: {
        invoke(cmd: string, args: CommandArgs = {}) {
          const payload = args.payload as CommandArgs | undefined;
          if (payload?.origin === "human" || payload?.origin === "import") {
            const route =
              payload.origin === "human" ? "human-direct" : "import-apply";
            args = {
              ...args,
              payload: bindCanonicalAuthorityContext(payload, route),
            };
          }
          return dispatchInvoke(cmd, args, { backend, shell: {} });
        },
      },
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    publishCurrentProjectId(null);
    if (backend) {
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle()).status,
      ).toBe("closed");
    }
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function seedProject(projectId: string, tail: string) {
    await createProject({ id: projectId, title: projectId });
    publishCurrentProjectId(projectId);
    const sceneId = `${projectId}-scene`;
    await createNode({
      id: sceneId,
      projectId,
      nodeType: "scene",
      title: "Scene",
      sortOrder: "a0",
    });
    await createEvent(
      { projectId, id: `${projectId}-legacy`, ordinal: tail, startTime: 0 },
      { origin: "import" },
    );
    return sceneId;
  }

  it.each(legacyVectors)(
    "画面の追加は旧末尾 %s の後ろに保存する",
    async (tail, expected) => {
      const projectId = `ui-${tail}`;
      await seedProject(projectId, tail);
      const created = await uiCreateEvent({ title: "Added", startTime: 1 });
      const events = await listEvents(projectId);
      expect(events.map(({ id, ordinal }) => [id, ordinal])).toEqual([
        [`${projectId}-legacy`, tail],
        [created.id, expected[0]],
      ]);
    },
  );

  it.each(legacyVectors)(
    "Scan は旧末尾 %s のある作品で再取り込み順を保つ",
    async (tail, expected) => {
      const projectId = `scan-${tail}`;
      const sceneId = await seedProject(projectId, tail);
      const { importEvents } = createScanImportOperations();
      const plan = (pass: number, order: number) =>
        scanEvent(projectId, sceneId, pass, order);
      for (const pass of [1, 2]) {
        const result = await importEvents(projectId, [
          plan(pass, 2),
          plan(pass, 1),
        ]);
        expect(result).toEqual({ imported: 2, errors: [] });
      }
      const events = await listEvents(projectId);
      expect(events.map(({ id, ordinal }) => [id, ordinal])).toEqual([
        [`${projectId}-legacy`, tail],
        ...[plan(1, 1), plan(1, 2), plan(2, 1), plan(2, 2)].map(
          ({ id }, index) => [id, expected[index]],
        ),
      ]);
    },
  );
});
