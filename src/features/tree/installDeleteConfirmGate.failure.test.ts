import { beforeEach, describe, expect, it, vi } from "vitest";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));
// 遅延の確認の本体を読み込めない状態を作る（chunk の読込の失敗に相当）。
vi.mock("./deleteRevealGate", () => {
  throw new Error("chunk load failed");
});

import { installDeleteConfirmGate } from "./installDeleteConfirmGate";
import { requestDeleteConfirm } from "./deleteConfirmGate";

beforeEach(() => {
  toastError.mockReset();
});

describe("installDeleteConfirmGate when the lazy chunk fails to load", () => {
  it("refuses the delete and tells the user", async () => {
    installDeleteConfirmGate();
    await expect(
      requestDeleteConfirm({ ids: ["scene-x"], projectId: "proj-install" }),
    ).resolves.toBe(false);
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
