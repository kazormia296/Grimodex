// @vitest-environment happy-dom
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ruleRow } from "../identityCorrection/ruleRowFixture";
import { TrackingTab } from "./TrackingTab";

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../identityCorrectionApi", () => ({
  listIdentityCorrectionRules: mocks.list,
  retireIdentityCorrectionRule: vi.fn(),
  reapplyIdentityCorrectionRule: vi.fn(),
}));

function renderTab(ids: { projectId?: string; entryId?: string } = {}) {
  return render(
    <TrackingTab
      contextMode="mentioned"
      excludedAliases={[]}
      surfaces={["ミラ"]}
      readings={{}}
      onContextModeChange={() => {}}
      onExcludedAliasesChange={() => {}}
      onReadingsChange={() => {}}
      onEstimateReadings={() => {}}
      estimatingReadings={false}
      showReadings={false}
      {...ids}
    />,
  );
}

describe("TrackingTab の覚えた規則の区画", () => {
  beforeEach(() => {
    mocks.list
      .mockReset()
      .mockResolvedValue([ruleRow({ kind: "cannot-link-surface" })]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("旗が閉じている間は、規則を読まず区画も出さない", async () => {
    renderTab({ projectId: "project-1", entryId: "entry-1" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.list).not.toHaveBeenCalled();
    expect(screen.queryByTestId("codex-learned-rules")).not.toBeInTheDocument();
  });

  it("旗を開き、項目の ID を渡した時だけ、この項目の規則の区画を出す", async () => {
    vi.stubEnv("VITE_CODEX_IDENTITY_CORRECTION_UI", "true");
    const { unmount } = renderTab();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.list).not.toHaveBeenCalled();
    unmount();

    renderTab({ projectId: "project-1", entryId: "entry-1" });
    // 区画は遅延 chunk なので、全体の試験で負荷が高い時のために待ちを長くする。
    expect(
      await screen.findByTestId("codex-learned-rules", {}, { timeout: 10_000 }),
    ).toBeVisible();
    expect(screen.getByText("「ミラ」× この項目")).toBeVisible();
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("project-1"));
  });
});
