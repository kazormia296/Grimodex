import { cleanup, render } from "@testing-library/react";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18next from "i18next";
import "@/lib/i18n";
import { WelcomeScreen } from "./WelcomeScreen";

const { state } = vi.hoisted(() => ({
  state: {
    globalSettings: { hasSeenWelcome: false, uiLanguage: "ja" },
    error: null as string | null,
    updateGlobalSettings: vi.fn(() => Promise.resolve(true)),
    seedAndOpenSample: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock("./store", () => ({
  useWorkspaceStore: Object.assign(
    (selector: (s: typeof state) => unknown) => selector(state),
    { getState: () => state },
  ),
}));

afterEach(cleanup);

describe("初回起動の画面", () => {
  it("後から読む案内のカードが、そのまま表示される", async () => {
    render(<WelcomeScreen />);
    await expect
      .element(page.getByRole("button", { name: i18next.t("preflight.next") }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: i18next.t("preflight.skip") }))
      .toBeVisible();
  });
});
