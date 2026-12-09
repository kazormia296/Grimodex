// @vitest-environment happy-dom
/**
 * 2 つの窓で作品の AI 使用方針を開いた時の保存。
 *
 * 画面は 1 つだけ出す。別の窓の保存は、この窓の store も保存の列も通さず、
 * 保存先を直接書き替えて表す（実際の別窓は、どちらも共有しない）。
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { projects } from "@/db/schema";
import { parseAiPolicy, serializeAiPolicy } from "@/features/ai-policy/parse";
import { getAiFeatureBlockReason } from "@/features/ai-policy/policyGuard";
import { expandPreset, inferPreset } from "@/features/ai-policy/preset";
import type { AiPolicyToggles } from "@/features/ai-policy/types";
import { updateProject } from "@/features/project/api";
import { useProjectStore } from "@/features/project/projectStore";
import { nextProjectVersion } from "@/features/project/projectVersion";
import {
  reloadProjectListEventually,
  reloadProjectListOrThrow,
} from "@/features/project/reloadProjectList";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { installBrowserMock } from "@/lib/tauri";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";

import {
  _resetProjectMetadataWritesForTests,
  flushProjectMetadataWrites,
} from "../hooks/projectMetadataWriteQueue";
import { AiProjectSettings } from "./AiProjectSettings";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));
vi.mock("../useSettingControl", () => ({
  useSettingBoolean: (_key: string, fallback: boolean) => ({
    value: fallback,
    setValue: vi.fn(),
  }),
}));

const PROJECT = "ai-policy-two-windows";
// 版は保存のたびに今の時刻へ進むので、初期値は過去にする。
const OPENED_AT = "2026-01-01T00:00:00.000Z";

const policyOf = (toggles: AiPolicyToggles) =>
  serializeAiPolicy({ preset: inferPreset(toggles), toggles });

let mock: PersistentBrowserMock;

beforeEach(async () => {
  mock = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installBrowserMock(mock);
  await db.delete(projects).where(eq(projects.id, PROJECT));
  await db.insert(projects).values({
    id: PROJECT,
    title: "Two windows",
    aiPolicy: policyOf(expandPreset("full")),
    createdAt: OPENED_AT,
    updatedAt: OPENED_AT,
  });
  publishCurrentProjectId(PROJECT);
  useProjectStore.setState({ currentProjectId: PROJECT });
});

afterEach(() => {
  cleanup();
  _resetProjectMetadataWritesForTests();
  // 閉じないと、件数が増えた時に仮の DB のメモリが足りなくなる。
  mock.close();
});

async function openWindow() {
  const view = render(
    <RuntimeCapabilitiesProvider target="electron">
      <AiProjectSettings />
    </RuntimeCapabilitiesProvider>,
  );
  const toggle = (label: string): HTMLInputElement => {
    const row = [...view.container.querySelectorAll("[data-setting-row]")].find(
      (candidate) => candidate.textContent?.startsWith(label),
    );
    const input = row?.querySelector('input[type="checkbox"]');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error(`toggle not found: ${label}`);
    }
    return input;
  };
  await waitFor(() => toggle("本文書き込み"));
  return { toggle };
}

async function storedRow() {
  const [row] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, PROJECT));
  return row;
}

/** 別の窓の保存。この窓は知らない。版は本物の保存と同じく前へ進める。 */
async function otherWindowSaves(aiPolicy: string) {
  const { updatedAt } = await storedRow();
  await db
    .update(projects)
    .set({ aiPolicy, updatedAt: nextProjectVersion(updatedAt) })
    .where(eq(projects.id, PROJECT));
}

async function storedToggles() {
  return parseAiPolicy((await storedRow()).aiPolicy).toggles;
}

describe("AI 使用方針を 2 つの窓で開いた時の保存", () => {
  it("別の窓でオフにした項目は、この窓で別の項目を変えてもオンに戻らない", async () => {
    const view = await openWindow();
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );

    fireEvent.click(view.toggle("分析"));
    await flushProjectMetadataWrites();

    const toggles = await storedToggles();
    expect(toggles.analysis).toBe(false);
    expect(toggles.bodyWrite).toBe(false);
    // 保存の後は、別の窓の変更もこの画面に出る。
    await waitFor(() =>
      expect(view.toggle("本文書き込み").checked).toBe(false),
    );
    expect(view.toggle("分析").checked).toBe(false);
  });

  it("作品の一覧が読み直されたら、開いたままの画面もそろう", async () => {
    const view = await openWindow();
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );

    await useProjectStore.getState().refreshProjects();

    await waitFor(() =>
      expect(view.toggle("本文書き込み").checked).toBe(false),
    );
  });

  it("読んでから書くまでの間に別の保存が入っても、消さない", async () => {
    const view = await openWindow();
    const invoke = mock.invoke.bind(mock);
    let patches = 0;
    const spy = vi.spyOn(mock, "invoke").mockImplementation((async (
      command: string,
      args?: Record<string, unknown>,
    ) => {
      // 1 回目の書込みは読み取りの後。そこへ別の窓の保存が先に入る。
      if (command === "project_patch" && ++patches === 1) {
        await otherWindowSaves(
          policyOf({ ...expandPreset("full"), bodyWrite: false }),
        );
      }
      return invoke(command, args);
    }) as typeof mock.invoke);

    fireEvent.click(view.toggle("分析"));
    await flushProjectMetadataWrites();
    spy.mockRestore();

    expect(patches).toBe(2);
    expect(await storedToggles()).toMatchObject({
      analysis: false,
      bodyWrite: false,
    });
  });

  it("方針の保存は、時刻が進んでいなくても版を先へ進める", async () => {
    const ahead = "2099-01-01T00:00:00.000Z";
    await db
      .update(projects)
      .set({ updatedAt: ahead })
      .where(eq(projects.id, PROJECT));
    const view = await openWindow();

    fireEvent.click(view.toggle("分析"));
    await flushProjectMetadataWrites();

    const [row] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, PROJECT));
    expect(row.updatedAt).toBe("2099-01-01T00:00:00.001Z");
  });

  it("一覧を読み直すと、実行を止める判定も別の窓のオフにそろう", async () => {
    await useProjectStore.getState().refreshProjects();
    expect(getAiFeatureBlockReason("bodyWrite")).toBeNull();
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );

    await reloadProjectListOrThrow();

    expect(getAiFeatureBlockReason("bodyWrite")).toBe("policy");
  });

  it("一覧を読み直せない時は投げて、受け口が知らせを残せるようにする", async () => {
    await useProjectStore.getState().refreshProjects();
    const spy = vi
      .spyOn(mock, "invoke")
      .mockRejectedValue(new Error("db_execute timed out"));

    await expect(reloadProjectListOrThrow()).rejects.toThrow("not reloaded");
    spy.mockRestore();
  });

  it("別の窓が後から選んだ方針の上に、この窓のオンを重ねない", async () => {
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );
    const view = await openWindow();
    await otherWindowSaves(policyOf(expandPreset("off")));

    fireEvent.click(view.toggle("本文書き込み"));
    await flushProjectMetadataWrites();

    expect(await storedToggles()).toEqual(expandPreset("off"));
    await waitFor(() =>
      expect(view.toggle("本文書き込み").checked).toBe(false),
    );
  });

  it("書く途中に別の窓が選んだ方針にも、重ね直しでオンを書かない", async () => {
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );
    const view = await openWindow();
    const invoke = mock.invoke.bind(mock);
    let patches = 0;
    const spy = vi.spyOn(mock, "invoke").mockImplementation((async (
      command: string,
      args?: Record<string, unknown>,
    ) => {
      if (command === "project_patch" && ++patches === 1) {
        await otherWindowSaves(policyOf(expandPreset("off")));
      }
      return invoke(command, args);
    }) as typeof mock.invoke);

    fireEvent.click(view.toggle("本文書き込み"));
    await flushProjectMetadataWrites();
    spy.mockRestore();

    expect(patches).toBe(2);
    expect(await storedToggles()).toEqual(expandPreset("off"));
  });

  it("一覧を読めない時は読めるまで続けて、判定をそろえる", async () => {
    await useProjectStore.getState().refreshProjects();
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );
    const spy = vi
      .spyOn(mock, "invoke")
      .mockRejectedValueOnce(new Error("db_execute timed out"));

    await reloadProjectListEventually(() => true);
    expect(getAiFeatureBlockReason("bodyWrite")).toBeNull();

    await waitFor(
      () => expect(getAiFeatureBlockReason("bodyWrite")).toBe("policy"),
      { timeout: 3000 },
    );
    spy.mockRestore();
  });

  it("別の窓がオンにしてから元へ戻した後は、古い画面のオンを書かない", async () => {
    const closed = policyOf({ ...expandPreset("full"), bodyWrite: false });
    await otherWindowSaves(closed);
    const view = await openWindow();
    await otherWindowSaves(policyOf(expandPreset("full")));
    await otherWindowSaves(closed);

    fireEvent.click(view.toggle("本文書き込み"));
    await flushProjectMetadataWrites();

    expect((await storedToggles()).bodyWrite).toBe(false);
  });

  it("方針でない保存も、版を先へ進める", async () => {
    const ahead = "2099-01-01T00:00:00.000Z";
    await db
      .update(projects)
      .set({ updatedAt: ahead })
      .where(eq(projects.id, PROJECT));

    await updateProject(PROJECT, { title: "Renamed" });

    expect((await storedRow()).updatedAt).toBe("2099-01-01T00:00:00.001Z");
  });

  it("古い一覧が後から着いても、画面の方針を戻さない", async () => {
    const stale = await storedRow();
    await otherWindowSaves(
      policyOf({ ...expandPreset("full"), bodyWrite: false }),
    );
    const view = await openWindow();
    expect(view.toggle("本文書き込み").checked).toBe(false);

    useProjectStore.setState({ projects: [stale] });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(view.toggle("本文書き込み").checked).toBe(false);
  });

  it("保存値が壊れていた時は、書き込みを閉じた値の上に重ねる", async () => {
    const view = await openWindow();
    await otherWindowSaves("{broken");

    fireEvent.click(view.toggle("分析"));
    await flushProjectMetadataWrites();

    expect(await storedToggles()).toMatchObject({
      analysis: false,
      bodyWrite: false,
      structureWrite: false,
      knowledgeWrite: false,
    });
  });
});
