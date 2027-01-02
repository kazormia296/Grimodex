import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  panel: false,
  loadEntries: vi.fn(async () => {}),
  schedule: vi.fn(),
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: { getState: () => ({ loadEntries: mocks.loadEntries }) },
}));
vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: mocks.schedule,
}));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => mocks.panel,
}));

import { fanOutCodexChanges } from "./externalWriteCodexFanOut";

beforeEach(() => {
  mocks.panel = false;
  mocks.schedule.mockClear();
});

it("外からの項目の変更の後、主窓だけが言及の補いを予約する", async () => {
  await fanOutCodexChanges(
    "p1",
    () => true,
    () => {},
  );
  expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith("p1");

  mocks.schedule.mockClear();
  mocks.panel = true;
  const refreshIme = vi.fn();
  await fanOutCodexChanges("p1", () => true, refreshIme);
  expect(refreshIme).toHaveBeenCalledExactlyOnceWith("p1");
  expect(mocks.schedule).not.toHaveBeenCalled();
});

it("読み直す間に作品が替わったら、予約しない", async () => {
  let current = true;
  mocks.loadEntries.mockImplementationOnce(async () => {
    current = false;
  });
  await fanOutCodexChanges(
    "p1",
    () => current,
    () => {},
  );
  expect(mocks.schedule).not.toHaveBeenCalled();
});
