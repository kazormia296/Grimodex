import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bindRendererAuthorityForIpc } from "./ipc.js";
import { NAPI_COMMANDS, type NapiBackendLike } from "../shared/ipcContract.js";

vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);
vi.mock("electron", () => ({ BrowserWindow: {}, dialog: {}, ipcMain: {} }));
vi.mock("./windows.js", () => ({}));

// 画面が送る一括操作の形（origin を含む）を、Main の束縛と実 Native に通す。
// 直す前は origin が無く、Main が経路を決められずに拒んでいた。
it("画面の形の一括の消去（origin: human）を実 Native で 1 回通す", async () => {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  const root = mkdtempSync(join(tmpdir(), "chronicle-bulk-origin-"));
  const backend = new Backend(root);
  const projectId = "default-project";
  const run = (command: string, args: Record<string, unknown>) =>
    NAPI_COMMANDS[command].run(backend, args, {} as never);
  try {
    const workspace = join(root, "workspace");
    await backend.openWorkspace(workspace);
    const createArgs = bindRendererAuthorityForIpc(
      "event_create",
      {
        payload: {
          requestId: "create-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          title: "消去の対象",
          startTime: 1,
          startMinute: null,
          startGranularity: "day",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      },
      1,
    );
    const created = (await run("event_create", createArgs)) as {
      entityId: string;
      version: number;
    };
    const bulkArgs = bindRendererAuthorityForIpc(
      "chronicle_bulk_mutate",
      {
        payload: {
          requestId: "bulk-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          operations: [
            {
              kind: "eventClearDate",
              eventId: created.entityId,
              baseVersion: created.version,
            },
          ],
        },
      },
      1,
    );
    const result = await run("chronicle_bulk_mutate", bulkArgs);
    expect(JSON.stringify(result)).toContain("eventClearDate");
  } finally {
    // Native の裏の書込みを止めてから消す。止めないと rmdir が ENOTEMPTY で落ちる。
    await backend.shutdownWorkspaceLifecycle?.();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it("画面の形の一括のレーン変更（origin: human）を実 Native で 1 回通す", async () => {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  const root = mkdtempSync(join(tmpdir(), "chronicle-bulk-origin-"));
  const backend = new Backend(root);
  const projectId = "default-project";
  const run = (command: string, args: Record<string, unknown>) =>
    NAPI_COMMANDS[command].run(backend, args, {} as never);
  try {
    await backend.openWorkspace(join(root, "workspace"));
    const createArgs = bindRendererAuthorityForIpc(
      "event_create",
      {
        payload: {
          requestId: "create-lane-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          title: "レーン変更の対象",
          startTime: 1,
          startMinute: null,
          startGranularity: "day",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      },
      1,
    );
    const created = (await run("event_create", createArgs)) as {
      entityId: string;
      version: number;
    };
    const bulkArgs = bindRendererAuthorityForIpc(
      "chronicle_bulk_mutate",
      {
        payload: {
          requestId: "bulk-lane-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          operations: [
            {
              kind: "eventSetLane",
              eventId: created.entityId,
              baseVersion: created.version,
              primaryCodexId: null,
              laneGroup: null,
            },
          ],
        },
      },
      1,
    );
    const result = await run("chronicle_bulk_mutate", bulkArgs);
    expect(JSON.stringify(result)).toContain("eventSetLane");
  } finally {
    // Native の裏の書込みを止めてから消す。止めないと rmdir が ENOTEMPTY で落ちる。
    await backend.shutdownWorkspaceLifecycle?.();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it("画面の形の一括の移動（origin: human）を実 Native で 1 回通す", async () => {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  const root = mkdtempSync(join(tmpdir(), "chronicle-bulk-origin-"));
  const backend = new Backend(root);
  const projectId = "default-project";
  const run = (command: string, args: Record<string, unknown>) =>
    NAPI_COMMANDS[command].run(backend, args, {} as never);
  try {
    await backend.openWorkspace(join(root, "workspace"));
    const createArgs = bindRendererAuthorityForIpc(
      "event_create",
      {
        payload: {
          requestId: "create-move-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          title: "移動の対象",
          startTime: 1,
          startMinute: null,
          startGranularity: "day",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          precision: "exact",
        },
      },
      1,
    );
    const created = (await run("event_create", createArgs)) as {
      entityId: string;
      version: number;
    };
    const bulkArgs = bindRendererAuthorityForIpc(
      "chronicle_bulk_mutate",
      {
        payload: {
          requestId: "bulk-move-1",
          projectId,
          sessionId: "session",
          surface: "manual",
          origin: "human",
          operations: [
            {
              kind: "eventSetDate",
              eventId: created.entityId,
              baseVersion: created.version,
              startTime: 2,
              startMinute: null,
              startGranularity: "day",
              endTime: null,
              endMinute: null,
              endGranularity: "none",
            },
          ],
        },
      },
      1,
    );
    const result = await run("chronicle_bulk_mutate", bulkArgs);
    expect(JSON.stringify(result)).toContain("eventSetDate");
  } finally {
    // Native の裏の書込みを止めてから消す。止めないと rmdir が ENOTEMPTY で落ちる。
    await backend.shutdownWorkspaceLifecycle?.();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
