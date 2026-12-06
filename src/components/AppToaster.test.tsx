// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@testing-library/react";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock, Toaster: () => null }));

import { AppToaster } from "./AppToaster";
import { leaveNoticeForReload } from "@/lib/noticeAfterReload";

beforeEach(() => {
  vi.clearAllMocks();
  window.sessionStorage.clear();
});

describe("AppToaster", () => {
  it("reload の前に残した知らせを、次の起動で 1 回だけ出す", () => {
    leaveNoticeForReload({ title: "題", description: "説明" });

    const first = render(<AppToaster />);
    first.unmount();
    render(<AppToaster />);

    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error).toHaveBeenCalledWith("題", {
      description: "説明",
    });
  });

  it("残した知らせが無ければ何も出さない", () => {
    render(<AppToaster />);
    expect(toastMock.error).not.toHaveBeenCalled();
  });
});
