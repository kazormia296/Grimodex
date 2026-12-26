// @vitest-environment happy-dom
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { dispatchInvoke, type CommandArgs } from "../shared/ipcContract.js";
import { ExternalMountManager } from "./externalMount.js";
import { createProfileDataGuard } from "./profileDataGuard.js";

it("実ファイルの照合で登録先内の不在と登録先の切断を区別する", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "grim-mount-"));
  const root = path.join(base, "root");
  const profile = path.join(base, "profile");
  const manager = new ExternalMountManager(vi.fn(), {
    profileDataGuard: createProfileDataGuard(() => profile),
    watcherFactory: () => ({ on: vi.fn(), close: async () => {} }),
  });
  try {
    mkdirSync(profile);
    mkdirSync(root);
    writeFileSync(path.join(root, "present.md"), "");
    await manager.register("r", root, "M");
    const shell = manager.buildHandlers();
    const invoke = vi.fn((cmd: string, args: CommandArgs) =>
      dispatchInvoke(cmd, args, { backend: null, shell }),
    );
    vi.stubGlobal("grimodex", { invoke });
    const modulePath = "@/features/external-mount/mountManager";
    const { confirmedAbsent } = await import(/* @vite-ignore */ modulePath);
    const check = (name: string) => confirmedAbsent("r", name, () => true);
    expect(await check("absent.md")).toBe(true);
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "external_mount_file_mtime",
      "external_mount_read_file",
    ]);
    expect(await check("present.md")).toBe(false);
    renameSync(root, path.join(base, "offline"));
    expect(await check("absent.md")).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    await manager.disposeAll();
    rmSync(base, { recursive: true, force: true });
  }
});
