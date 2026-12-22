import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { BLOCKING_CONFIRMS } from "./blockingConfirm";

// 確認画面の印を付ける場所。足す・外す時はここも直す（一覧は blockingConfirm.ts）。
const EXPECTED: Record<string, string[]> = {
  "components/ChatStopConfirmDialog.tsx": ["app-close", "workspace-switch"],
  "components/CloseSaveFailureDialog.tsx": ["app-close"],
  "features/project/ProjectMenuDialogs.tsx": ["data-delete"],
  "features/revision/ProjectSnapshotModal.tsx": ["snapshot-restore"],
  "features/revision/RevisionHistoryModal.tsx": ["snapshot-restore"],
  "features/settings/categories/DataCategory.tsx": ["data-delete"],
  "features/tree/deleteRevealGate.tsx": ["data-delete"],
  "features/tree/DeleteConfirmDialog.tsx": ["data-delete"],
  "features/grid/ChapterColumnDeleteDialog.tsx": ["data-delete"],
  "features/grid/GridFolderMenu.tsx": ["data-delete"],
  "features/grid/GridFolderCardContextMenu.tsx": ["data-delete"],
  "features/layout/adaptive/mobile/PhoneSceneNavigator.tsx": ["data-delete"],
  "features/grid/GridPanel.tsx": ["data-delete"],
  "features/trash-bin/ConfirmDialog.tsx": ["data-delete"],
  "features/workspace/WorkspaceTrustDialog.tsx": ["workspace-switch"],
};

it("本番コードの確認マーカーが、ファイルと種類の期待どおりで、一覧の外の種類が無い", () => {
  const src = fileURLToPath(new URL("../", import.meta.url));
  const found: Record<string, string[]> = {};
  for (const entry of readdirSync(src, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.tsx?$/u.test(entry.name)) continue;
    if (/\.(?:test|spec|stories)\.tsx?$/u.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const ids = new Set<string>();
    for (const [, value] of readFileSync(file, "utf8").matchAll(
      /\bdata-blocking-confirm\s*=\s*("[^"]+"|\{[^}]*\})/gu,
    )) {
      for (const [, id] of value.matchAll(/(?:^|[?:])\s*"([^"]+)"/gu)) {
        ids.add(id);
      }
    }
    if (ids.size > 0) {
      found[relative(src, file).replaceAll("\\", "/")] = [...ids].sort();
    }
  }
  expect(found).toEqual(EXPECTED);
  const allowed = new Set<string>(BLOCKING_CONFIRMS);
  expect(
    Object.values(EXPECTED)
      .flat()
      .every((id) => allowed.has(id)),
  ).toBe(true);
  expect(new Set(Object.values(EXPECTED).flat())).toEqual(allowed);
});
