import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { changeUiLanguage } from "@/lib/i18n";
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (state: unknown) => unknown) =>
    selector({ nodes: [], setActiveScene: vi.fn() }),
}));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => "project-1",
}));
vi.mock("./attributionStore", () => ({
  useAttributionStore: (selector: (state: unknown) => unknown) =>
    selector({ setScope: vi.fn() }),
}));
vi.mock("./projectStats", () => ({
  loadProjectAttributionStats: vi.fn(async () => ({})),
  loadKnowledgeAttributionStats: vi.fn(async () => ({})),
}));
vi.mock("./projectAuthorship", () => ({
  buildProjectAuthorshipReport: vi.fn(),
}));
vi.mock("./exportReport", () => ({
  exportAuthorshipJson: vi.fn(),
  exportAuthorshipHtml: vi.fn(),
  downloadTextFile: vi.fn(),
}));
vi.mock("./ProvenanceAnalyticsSection", () => ({
  ProvenanceAnalyticsSection: () => null,
}));
vi.mock("@/features/ai-audit/exportBoundary", () => ({
  captureAiAuditExportIdentity: vi.fn(),
  runAiAuditExportBoundary: vi.fn(),
}));
vi.mock("@/features/ai-audit/exportBundle", () => ({
  buildAiAuditBundle: vi.fn(),
  downloadAiAuditBundle: vi.fn(),
}));

import { AttributionProjectView } from "./AttributionProjectView";

afterEach(cleanup);

describe("監査 ZIP の常時表示 notice", () => {
  it("狭い幅と通常幅で日本語・英語の案内が見え、折り返して収まる", async () => {
    for (const [width, size] of [
      [320, "narrow"],
      [1024, "normal"],
    ] as const) {
      await page.viewport(width, 720);
      for (const nextLanguage of ["ja", "en"] as const) {
        await changeUiLanguage(nextLanguage);
        const { container, unmount } = render(<AttributionProjectView />);
        const notice = screen.getByText(
          nextLanguage === "ja"
            ? ja.attribution.exportAiAuditBundleContentScope
            : en.attribution.exportAiAuditBundleContentScope,
        );
        expect(notice).toBeVisible();
        expect(notice.getBoundingClientRect().width).toBeGreaterThan(0);
        expect(notice.scrollWidth).toBeLessThanOrEqual(notice.clientWidth);
        unmount();
      }
    }
  });
});
