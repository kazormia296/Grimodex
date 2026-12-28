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

it("作者の前後関係を実 Native で登録し、一覧の版を使って取り消す", async () => {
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
    await backend.openWorkspace(join(root, "workspace"));
    const versions: number[] = [];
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
      versions.push(scene.version);
    }
    const payload = {
      ...human("create"),
      before: { kind: "scene", sceneId: "a0" },
      after: { kind: "scene", sceneId: "a1" },
      seen: { before: versions[0], after: versions[1] },
    };
    await expect(
      backend.narrativeAuthorOrderCreate!({ ...payload, origin: "ai-apply" }),
    ).rejects.toThrow();
    const row = (await run("narrative_author_order_create", { payload })) as {
      orderId: string;
      rowVersion: number;
    };
    expect(row).toMatchObject({
      before: payload.before,
      after: payload.after,
      savedMark: "undetermined",
      rowVersion: 0,
    });
    const list = () => run("narrative_author_order_list", { projectId });
    expect(await list()).toEqual([row]);
    const cancel = { ...human("cancel"), orderId: row.orderId };
    await expect(
      run("narrative_author_order_cancel", { payload: { ...cancel, seen: 1 } }),
    ).rejects.toThrow();
    expect(await list()).toEqual([row]);
    await run("narrative_author_order_cancel", {
      payload: { ...cancel, seen: row.rowVersion },
    });
    expect(await list()).toEqual([]);
  } finally {
    await backend.shutdownWorkspaceLifecycle!();
    rmSync(root, { recursive: true, force: true });
  }
});
