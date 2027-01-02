// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it } from "vitest";
import i18n from "@/lib/i18n";
import { resolveRuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
import { LauncherScreen } from "./LauncherScreen";
import { WelcomeScreen } from "./WelcomeScreen";
import { useWorkspaceStore } from "./store";

// 初回の Welcome は PreflightCard を遅延で読む。混んだ機械では 1 回目が待ちの
// 上限を超えるので、先に読んでおく。
beforeAll(async () => {
  await import("@/features/onboarding/PreflightCard");
}, 60_000);

afterEach(() => {
  cleanup();
  useWorkspaceStore.setState({ globalSettings: null });
});

it.each([
  ["起動画面", LauncherScreen, true, "launcher.openFolder"],
  ["初回の Welcome", WelcomeScreen, false, "preflight.next"],
  ["通常の Welcome", WelcomeScreen, true, "welcome.selectFolder"],
] as const)(
  "取込みの能力が有効でも、%s に Web Editor の取込みの導線を出さない",
  async (_, Screen, hasSeenWelcome, action) => {
    expect(resolveRuntimeCapabilities("electron").genericProjectTransfer).toBe(
      true,
    );
    useWorkspaceStore.setState({
      globalSettings: {
        recentWorkspaces: [],
        lastActiveWorkspace: null,
        theme: "system",
        uiLanguage: "ja",
        uiScale: 1,
        showLauncherOnStartup: true,
        hasSeenWelcome,
      },
    });
    render(
      <RuntimeCapabilitiesProvider target="electron">
        <Screen />
      </RuntimeCapabilitiesProvider>,
    );

    // 混んだ機械では描画と役割の検索も遅いので、既定の上限より長く待つ。
    await screen.findByRole(
      "button",
      { name: i18n.t(action) },
      { timeout: 10_000 },
    );
    expect(screen.queryByText(/Web Editor|hostedEditor\./i)).toBeNull();
  },
  60_000,
);
