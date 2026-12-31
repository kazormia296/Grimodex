// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { toast } from "sonner";
import { afterThreadDelete } from "./threadDeleteFailure";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const MESSAGE =
  "スレッドを削除できませんでした。作品を開き直してから、もう一度お試しください。";

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("afterThreadDelete", () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockClear();
  });

  it("成功した時は元に戻す処理も知らせも行わない", async () => {
    const onFailed = vi.fn();
    afterThreadDelete(Promise.resolve(undefined), onFailed);
    await settle();
    expect(onFailed).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("失敗した時は元に戻す処理を行い、知らせを 1 回だけ出す", async () => {
    const onFailed = vi.fn();
    afterThreadDelete(Promise.reject(new Error("refused")), onFailed);
    await settle();
    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(MESSAGE);
  });

  it("Promise でない戻り値（void）でも知らせを出さない", async () => {
    const onFailed = vi.fn();
    afterThreadDelete(undefined, onFailed);
    await settle();
    expect(onFailed).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
