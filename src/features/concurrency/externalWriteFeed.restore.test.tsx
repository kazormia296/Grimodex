// @vitest-environment happy-dom
/**
 * ほかの窓が作品を復元した後の、この窓の「元に戻す」。
 *
 * 画面と feed はこの窓のもの 1 つだけ。ほかの窓の保存は、session の id を変えて
 * 同じ保存先へ書いて表す（実際の別の窓は、この窓の store を通らない）。feed の
 * timer は使わず、通知の読み込みは試験が呼ぶ（session の id を変えている間に
 * timer の回が入らないように）。
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { changeEvents, codexEntries, codexEntryTags } from "@/db/schema";
import { useCodexStore } from "@/features/codex/codexStore";
import { RelationSection } from "@/features/codex/components/RelationSection";
import { TagSelector } from "@/features/codex/components/TagSelector";
import {
  createProjectSnapshot,
  restoreProjectSnapshot,
} from "@/features/revision/projectSnapshotApi";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import i18next from "@/lib/i18n";
import { installBrowserMock, invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

import {
  getExternalWriteCursorForTest,
  pollExternalWritesForTest,
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "./externalWriteFeed";

const h = vi.hoisted(() => ({ sessionId: "this-window" }));

vi.mock("@/features/timelapse/recorder", async (original) => ({
  ...(await original<typeof import("@/features/timelapse/recorder")>()),
  getRecorderSessionId: () => h.sessionId,
}));
vi.mock("@/features/codex/rustMatcher", async (original) => ({
  ...(await original<typeof import("@/features/codex/rustMatcher")>()),
  findMentionedEntriesAsync: async () => [],
}));

const PROJECT = "default-project";
const history = useGlobalHistoryStore.getState;

let browser: PersistentBrowserMock;

async function sql(statement: string) {
  await invoke("db_execute", { sql: statement, params: [], method: "run" });
}

beforeEach(async () => {
  h.sessionId = "this-window";
  setCurrentWorkspaceIdentity({ path: "/restore-feed-test", openRevision: 1 });
  publishCurrentProjectId(PROJECT);
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installBrowserMock(browser);
  registerExternalWriteProjectors({
    reloadForeshadows: async () => {},
    bumpChronicleRevision: () => {},
    reloadPlotThreads: async () => {},
    reloadLabels: async () => {},
    reloadProjects: async () => {},
  });
  await sql(`INSERT INTO codex_entries (id, project_id, type, name, parent_id, summary) VALUES
    ('parent-1', '${PROJECT}', 'character', '親一', NULL, NULL),
    ('parent-2', '${PROJECT}', 'character', '親二', NULL, NULL),
    ('child', '${PROJECT}', 'character', '子', 'parent-1', '復元点の概要')`);
  await sql(`INSERT INTO codex_tags (id, project_id, name, color) VALUES
    ('tag', '${PROJECT}', '目印', '#888888')`);
  await useCodexStore.getState().loadEntries();
  // feed の向きを作品に合わせ、今の末尾まで読んでおく。
  await processExternalEventsForTest([], PROJECT);
  await pollExternalWritesForTest();
});

afterEach(() => {
  cleanup();
  stopExternalWriteFeed();
  history().clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  browser.close();
});

async function childRow() {
  const [row] = await db
    .select({
      parentId: codexEntries.parentId,
      summary: codexEntries.summary,
    })
    .from(codexEntries)
    .where(eq(codexEntries.id, "child"));
  return row;
}

async function childTagIds() {
  const rows = await db
    .select({ tagId: codexEntryTags.tagId })
    .from(codexEntryTags)
    .where(eq(codexEntryTags.entryId, "child"));
  return rows.map((row) => row.tagId);
}

/** ほかの窓：復元点を取り、内容を変えてから復元する。この窓は通知を読む。 */
async function restoreInOtherWindow() {
  h.sessionId = "other-window";
  const snapshot = await createProjectSnapshot({ name: "復元点" });
  await sql(
    "UPDATE codex_entries SET summary = '後の概要', version = version + 1 WHERE id = 'child'",
  );
  const restored = await restoreProjectSnapshot(snapshot.id, "復元点");
  h.sessionId = "this-window";
  expect(restored.noOp).toBe(false);
  expect((await childRow()).summary).toBe("復元点の概要");
  const [marker] = await db
    .select()
    .from(changeEvents)
    .where(eq(changeEvents.opType, "project.snapshot.restore"));
  expect(marker?.sessionId).toBe("other-window");

  expect(getExternalWriteCursorForTest()).toBeLessThan(marker.sequence);
  await pollExternalWritesForTest();
  expect(getExternalWriteCursorForTest()).toBeGreaterThanOrEqual(
    marker.sequence,
  );
}

interface ScreenStep {
  /** 項目の画面の操作で、段を 1 つ積む。 */
  push: () => Promise<void>;
  /** 段が書いた値の読み方。 */
  read: () => Promise<unknown>;
  written: unknown;
  /** 段を再生した時の書込みの command。 */
  writeCommand: string;
}

const screenSteps: ScreenStep[] = [
  {
    async push() {
      const target = useCodexStore
        .getState()
        .entries.find((entry) => entry.id === "parent-2");
      if (!target) throw new Error("missing fixture entry");
      const user = userEvent.setup();
      render(<RelationSection entry={target} />);
      await user.click(screen.getByText(i18next.t("codex.relation.addChild")));
      await user.type(screen.getByRole("textbox"), "子");
      await user.click(screen.getByRole("button", { name: /子$/ }));
    },
    read: async () => (await childRow()).parentId,
    written: "parent-2",
    writeCommand: "codex_update",
  },
  {
    async push() {
      const user = userEvent.setup();
      render(
        <TagSelector
          entityKind="codex"
          entryId="child"
          entryType="character"
          projectId={PROJECT}
          selectedTags={[]}
          onTagsChange={vi.fn()}
        />,
      );
      await user.click(
        screen.getByRole("button", {
          name: i18next.t("codex.tagSelector.addTag"),
        }),
      );
      await user.click(await screen.findByRole("button", { name: "目印" }));
    },
    read: childTagIds,
    written: ["tag"],
    writeCommand: "entity_tags_set",
  },
];

it.each(screenSteps)(
  "項目の画面から積んだ段は、ほかの窓の復元の通知の後に残らない（%#）",
  async ({ push, read, written, writeCommand }) => {
    await push();
    await waitFor(() => expect(history().past).toHaveLength(1));
    expect(await read()).toEqual(written);

    await restoreInOtherWindow();
    expect(await read()).toEqual(written);
    expect(history()).toMatchObject({ past: [], future: [] });
    const spy = vi.spyOn(browser, "invoke");

    await act(async () => history().undo());

    expect(await read()).toEqual(written);
    expect(spy.mock.calls.map(([command]) => command)).not.toContain(
      writeCommand,
    );
  },
);
