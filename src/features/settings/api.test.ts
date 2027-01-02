import { describe, it, expect, beforeEach, vi } from "vitest";
const { mockRecordChangeEvent } = vi.hoisted(() => ({
  mockRecordChangeEvent: vi.fn(),
}));

vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: mockRecordChangeEvent,
}));

import {
  deleteProjectSetting,
  getSetting,
  getProjectSetting,
  getAllProjectSettings,
  NATIVE_OWNED_PROJECT_SETTING_ERROR,
  setSetting,
  setProjectSetting,
  getSettingsByPrefix,
  deleteSetting,
} from "./api";
import {
  isProseDeferred,
  markProseDeferred,
} from "@/features/agent-writes/proseDeferral";
import { SCAN_IMPORT_STATE_KEY } from "@/features/import/scan/scanImportState";
import { CODEX_PENDING_REAPPLY_SETTING_KEY } from "@/features/codex/identityCorrection/pendingReapplyKey";

// Uses the browser-mock DB (in-memory SQLite via sql.js)

beforeEach(async () => {
  // Clean up settings between tests
  const { db } = await import("@/db/client");
  const { appSettings, projectSettings } = await import("@/db/schema");
  await db.delete(appSettings);
  await db.delete(projectSettings);
  mockRecordChangeEvent.mockClear();
});

describe("settings api", () => {
  it("提案の印は個別に取得できるが、履歴と既定値に渡す一括取得には出ない", async () => {
    const key = "editor.deferredProse.stage-1";
    await markProseDeferred("stage-1");
    expect(await getProjectSetting("default-project", key)).toBe("1");
    expect(await isProseDeferred("default-project", "stage-1")).toBe(true);
    expect(await isProseDeferred("project-b", "stage-1")).toBe(false);
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();

    await setProjectSetting("default-project", "export.format", "docx");
    expect(await getAllProjectSettings("default-project")).toEqual({
      "export.format": "docx",
    });
    mockRecordChangeEvent.mockClear();
    await deleteProjectSetting("default-project", key);
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();
  });
  it("言及の走査の印と世代は、履歴と既定値に渡す一括取得には出ない", async () => {
    for (const key of [
      "internal.codex.bodyMentionIndex.v3",
      "internal.codex.bodyMentionGeneration",
    ]) {
      await setProjectSetting("default-project", key, "value");
      expect(await getProjectSetting("default-project", key)).toBe("value");
    }
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();
    expect(await getAllProjectSettings("default-project")).toEqual({});
  });
  it("returns null for missing key", async () => {
    expect(await getSetting("no.such.key")).toBeNull();
  });

  it("sets and gets a value", async () => {
    await setSetting("editor.fontSize", "20");
    expect(await getSetting("editor.fontSize")).toBe("20");
  });

  it("upserts on duplicate key", async () => {
    await setSetting("editor.fontSize", "18");
    await setSetting("editor.fontSize", "22");
    expect(await getSetting("editor.fontSize")).toBe("22");
  });

  it("deletes a key", async () => {
    await setSetting("display.theme", "dark");
    await deleteSetting("display.theme");
    expect(await getSetting("display.theme")).toBeNull();
  });

  it("getSettingsByPrefix returns matching keys", async () => {
    await setSetting("editor.fontSize", "16");
    await setSetting("editor.lineHeight", "1.8");
    await setSetting("display.theme", "dark");
    const result = await getSettingsByPrefix("editor.");
    expect(result["editor.fontSize"]).toBe("16");
    expect(result["editor.lineHeight"]).toBe("1.8");
    expect(result["display.theme"]).toBeUndefined();
  });

  it("stores editor tab UI state per project without timelapse noise", async () => {
    await setProjectSetting(
      "default-project",
      "editor.tabState",
      '{"tabs":[]}',
    );

    expect(await getProjectSetting("default-project", "editor.tabState")).toBe(
      '{"tabs":[]}',
    );
    expect(await getProjectSetting("project-b", "editor.tabState")).toBeNull();
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();

    await deleteProjectSetting("default-project", "editor.tabState");
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();
  });

  it("keeps the identity-correction pending-reapply ledger out of the timelapse change log", async () => {
    await setProjectSetting(
      "default-project",
      CODEX_PENDING_REAPPLY_SETTING_KEY,
      '["rev-1"]',
    );
    expect(
      await getProjectSetting(
        "default-project",
        CODEX_PENDING_REAPPLY_SETTING_KEY,
      ),
    ).toBe('["rev-1"]');
    await deleteProjectSetting(
      "default-project",
      CODEX_PENDING_REAPPLY_SETTING_KEY,
    );
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();

    // 他の作品設定は、これまでどおり記録する。
    await setProjectSetting("default-project", "editor.fontSize", "20");
    expect(mockRecordChangeEvent).toHaveBeenCalledTimes(1);
  });

  it("rejects direct mutation of the Native-owned Scan state key before DB or event writes", async () => {
    await expect(
      setProjectSetting("default-project", SCAN_IMPORT_STATE_KEY, "staging"),
    ).rejects.toThrow(NATIVE_OWNED_PROJECT_SETTING_ERROR);
    expect(
      await getProjectSetting("default-project", SCAN_IMPORT_STATE_KEY),
    ).toBeNull();
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();

    await expect(
      deleteProjectSetting("default-project", SCAN_IMPORT_STATE_KEY),
    ).rejects.toThrow(NATIVE_OWNED_PROJECT_SETTING_ERROR);
    expect(mockRecordChangeEvent).not.toHaveBeenCalled();
  });
});
