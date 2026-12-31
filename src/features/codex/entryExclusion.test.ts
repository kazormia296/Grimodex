import { expect, it } from "vitest";
import {
  beginEntryExclusion,
  captureEntryExclusionCheck,
  clearEntryUnverified,
  markEntryUnverified,
} from "./entryExclusion";

it.each([
  "開始時の保存",
  "開始時の確認待ち",
  "現在の保存",
  "現在の確認待ち",
  "保存回数",
  "変更なし",
])("項目の除外の照合：%s", (mode) => {
  const id = crypto.randomUUID();
  const finish = mode === "開始時の保存" ? beginEntryExclusion(id) : undefined;
  if (mode === "開始時の確認待ち") markEntryUnverified(id);
  const check = captureEntryExclusionCheck();
  finish?.();
  clearEntryUnverified(id);
  const end = mode === "現在の保存" ? beginEntryExclusion(id) : undefined;
  if (mode === "現在の確認待ち") markEntryUnverified(id);
  if (mode === "保存回数") beginEntryExclusion(id)();
  try {
    expect(check(id)).toBe(mode !== "変更なし");
    expect(check(crypto.randomUUID())).toBe(false);
  } finally {
    end?.();
    clearEntryUnverified(id);
  }
});
