import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  bindCanonicalAuthorityContext,
  NAPI_COMMANDS,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);

vi.mock("electron", () => ({ BrowserWindow: {}, dialog: {}, ipcMain: {} }));
vi.mock("./windows.js", () => ({}));

it("作者の前後関係を実 Native で登録し、一覧の版を使って取り消す", () =>
  roundTrip(false));
it("Main が束縛した両セッションを実 Native に渡して登録する", () =>
  roundTrip(true));

async function roundTrip(throughMain: boolean) {
  const { Backend } = createRequire(import.meta.url)(
    "../native/grimodex-node/grimodex-node.node",
  ) as { Backend: new (appData: string) => NapiBackendLike };
  const root = mkdtempSync(join(tmpdir(), "author-orders-"));
  const backend = new Backend(root);
  const projectId = "default-project";
  const human = (requestId: string) =>
    bindCanonicalAuthorityContext(
      { projectId, requestId, sessionId: "session", origin: "human" },
      "human-direct",
    );
  const run = (command: string, args: Record<string, unknown>) =>
    NAPI_COMMANDS[command].run(backend, args, {} as never);
  try {
    const workspace = join(root, "workspace");
    await backend.openWorkspace(workspace);
    const snapshots = [];
    for (const id of ["a0", "a1"]) {
      const scene = JSON.parse(
        await backend.treeNodeCreate({
          ...human(id),
          id,
          parentId: null,
          nodeType: "scene",
          title: id,
          sortOrder: id,
        }),
      );
      const scope = JSON.parse(
        await backend.narrativeSceneScopeRead!({
          projectId,
          sceneId: id,
          expectedWorkspacePath: workspace,
        }),
      );
      snapshots.push({
        version: scene.version,
        storyTimeOrder: null,
        chronicleStartTime: null,
        chronicleStartMinute: null,
        chronicleStartGranularity: "none",
        chronicleEndTime: null,
        chronicleEndMinute: null,
        chronicleEndGranularity: "none",
        chroniclePrecision: "exact",
        queryIdentity: scope.binding.queryIdentity,
      });
    }
    const fields = {
      before: { kind: "scene", sceneId: "a0" },
      after: { kind: "scene", sceneId: "a1" },
      seen: { before: snapshots[0], after: snapshots[1] },
    };
    const payload = { ...human("create"), ...fields };
    const command = "narrative_author_order_create";
    let args: Record<string, unknown> = { payload };
    if (throughMain) {
      const { bindRendererAuthorityForIpc } = await import("./ipc.js");
      args = bindRendererAuthorityForIpc(
        command,
        {
          payload: {
            projectId,
            requestId: "create",
            sessionId: "session",
            origin: "human",
            ...fields,
          },
        },
        71,
      );
      expect(args.payload).toMatchObject({
        authoritySessionId: expect.any(String),
        writerSessionId: "session",
        authorityRoute: "human-direct",
      });
    } else {
      await expect(
        backend.narrativeAuthorOrderCreate!({ ...payload, origin: "ai-apply" }),
      ).rejects.toThrow();
    }
    const write = vi.spyOn(backend, "narrativeAuthorOrderCreate");
    const row = (await run(command, args)) as {
      orderId: string;
      rowVersion: number;
      seen: typeof fields.seen;
    };
    expect(write).toHaveBeenCalledExactlyOnceWith(args.payload);
    expect(row).toMatchObject({
      ...fields,
      savedMark: "undetermined",
      rowVersion: 0,
    });
    const list = () => run("narrative_author_order_list", { projectId });
    const rows = (await list()) as (typeof row)[];
    expect(rows).toEqual([row]);
    const cancel = {
      ...human("cancel"),
      orderId: rows[0].orderId,
      seen: rows[0].seen,
    };
    await expect(
      run("narrative_author_order_cancel", {
        payload: { ...cancel, rowVersion: 1 },
      }),
    ).rejects.toThrow();
    expect(await list()).toEqual([row]);
    await run("narrative_author_order_cancel", {
      payload: { ...cancel, rowVersion: rows[0].rowVersion },
    });
    expect(await list()).toEqual([]);
  } finally {
    await backend.shutdownWorkspaceLifecycle!();
    rmSync(root, { recursive: true, force: true });
  }
}
