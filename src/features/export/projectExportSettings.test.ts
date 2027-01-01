import { beforeEach, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { loadSettingsFromStore } from "./exportDataService";
import { generateExport } from "./exportEngine";
import { DEFAULT_EXPORT_SETTINGS, EXPORT_SETTING_KEYS } from "./types";
import { parseUserPresets } from "./exportUserPresets";

// 同じワークスペースの app_settings と 2 作品分の project_settings をメモリで代用。
const disk = vi.hoisted(() => ({
  app: {} as Record<string, string>,
  projects: { A: {}, B: {} } as Record<string, Record<string, string>>,
}));
vi.mock("@/features/settings/api", () => ({
  getSettingsByPrefix: async () => disk.app,
  getAllProjectSettings: async (id: string) => disk.projects[id],
  setSetting: async (k: string, v: string) => {
    disk.app[k] = v;
  },
  setProjectSetting: async (id: string, k: string, v: string) => {
    disk.projects[id][k] = v;
  },
}));
vi.mock("@/lib/globalSettings/repository", () => ({
  globalSettingsRepository: { read: async () => ({}) },
}));
vi.mock("@/features/project/projectStore", () => ({}));
vi.mock("@/db/client", () => ({ db: {} }));

beforeEach(() => {
  disk.app = {};
  disk.projects = { A: {}, B: {} };
});

async function exportText(projectId: string) {
  await useSettingsStore.getState().loadAll(projectId);
  const settings = loadSettingsFromStore(useSettingsStore.getState());
  const doc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "見本" }] }],
  };
  return generateExport({
    settings,
    checkedIds: new Set(["s"]),
    contentMap: { s: JSON.stringify(doc) },
    nodes: [
      {
        id: "s",
        projectId,
        parentId: null,
        nodeType: "scene",
        title: "章",
        synopsis: null,
        intent: null,
        sortOrder: "a0",
        status: null,
        storyTimeOrder: null,
        storyTimeLabel: null,
        povCharacterId: null,
        locationId: null,
        createdAt: "2026-01-01",
        charCount: 2,
        updatedAt: "2026-01-01",
      },
    ],
  });
}

it("作品 A の書き出しにだけ字下げと見出しを付け、作品 B の出力を変えない", async () => {
  const before = await exportText("B");
  expect(before).toBe("見本\n");
  await useSettingsStore.getState().loadAll("A");
  const store = useSettingsStore.getState();
  store.set(EXPORT_SETTING_KEYS.sceneTitle, "heading");
  store.set(EXPORT_SETTING_KEYS.paragraphIndent, "fullwidth-space");
  await store.flushPending();
  const after = await exportText("B");
  expect(await exportText("A")).toContain("　見本");
  expect(after, JSON.stringify(disk)).toBe(before);
  expect(disk.projects.A[EXPORT_SETTING_KEYS.paragraphIndent]).toBe(
    "fullwidth-space",
  );
  expect(disk.app).not.toHaveProperty([EXPORT_SETTING_KEYS.paragraphIndent]);
});

it("旧共通値を引き継がず、作品別の字下げ指定だけを使う", async () => {
  const key = EXPORT_SETTING_KEYS.paragraphIndent;
  disk.app[key] = "fullwidth-space";
  disk.projects.A[key] = "css";

  expect(await exportText("B")).toBe("見本\n");
  expect(useSettingsStore.getState().get(key)).toBe("none");
  await useSettingsStore.getState().loadAll("A");
  expect(useSettingsStore.getState().get(key)).toBe("css");
  expect(disk.app[key]).toBe("fullwidth-space");
  expect(disk.projects.B).toEqual({});
});

it("自作の型で選んだ字下げは、その作品だけに入る", async () => {
  const presets = parseUserPresets(
    JSON.stringify([
      {
        id: "preset-indent",
        name: "字下げ",
        settings: {
          ...DEFAULT_EXPORT_SETTINGS,
          paragraphIndent: "fullwidth-space",
        },
      },
    ]),
  );
  expect(presets[0]?.settings.paragraphIndent).toBe("fullwidth-space");

  await useSettingsStore.getState().loadAll("A");
  // 書き出しの設定で型を選ぶと、ExportDialog の handleSettingsChange が字下げを作品の設定へ書く。
  const store = useSettingsStore.getState();
  store.set(
    EXPORT_SETTING_KEYS.paragraphIndent,
    presets[0]?.settings.paragraphIndent ?? "none",
  );
  await store.flushPending();

  expect(await exportText("A")).toContain("　見本");
  expect(await exportText("B")).toBe("見本\n");
  expect(disk.app).not.toHaveProperty([EXPORT_SETTING_KEYS.paragraphIndent]);
});
