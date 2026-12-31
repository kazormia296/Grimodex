// @vitest-environment happy-dom
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  listCodexEntries,
  listCodexMatchTargets,
  updateCodexEntry,
  type CodexEntry,
  type CodexEntryWriteResult,
} from "../api";

// store は本物を使い、その下の IPC だけを差し替える。
vi.mock("../api", () => ({
  listCodexEntries: vi.fn(),
  listCodexMatchTargets: vi.fn(),
  getCodexEntry: vi.fn(),
  createCodexEntry: vi.fn(),
  updateCodexEntry: vi.fn(),
  deleteCodexEntry: vi.fn(),
  listCodexEntriesByMessageId: vi.fn(),
}));
vi.mock("../typeApi", () => ({ listCodexTypes: vi.fn(async () => []) }));
vi.mock("../search", () => ({ searchCodexEntries: vi.fn() }));
vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  getRecorderSessionId: () => "connections-test-session",
}));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));
const io = vi.hoisted(() => ({
  listRelations: vi.fn(),
  resolveHidden: vi.fn(),
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: (projectId: string) => io.listRelations(projectId),
}));
vi.mock("./readRelationRecordIds", () => ({
  readRelationRecordIds: vi.fn(async () => []),
}));
vi.mock("../codexRelationEvents", () => ({
  subscribeCodexRelationsChanged: () => () => {},
}));
vi.mock("./connectionsChatBridge", () => ({
  resolveConnectionsHiddenEntryIds: (
    projectId: string,
    entryIds: readonly string[],
  ) => io.resolveHidden(projectId, entryIds),
}));

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "../codexStore";
import { ConnectionsDialog } from "./ConnectionsDialog";

function row(id: string, name: string, version = 0) {
  return {
    id,
    projectId: "p",
    parentId: null,
    type: "character",
    name,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    contextMode: "mentioned",
    version,
  } as unknown as CodexEntry;
}
const self = row("self", "主人公");
const relation = {
  id: "link",
  fromCodexId: "self",
  toCodexId: "other",
  directionality: "directed",
  relationType: "友人",
  label: "友人",
};

// 描き直しが止まらない場合に、試験が固まらず落ちるようにする上限。
const RENDER_LIMIT = 200;
let renders = 0;
const countRender = () => {
  renders += 1;
  if (renders > RENDER_LIMIT) throw new Error("描き直しが止まらない");
};
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

beforeEach(() => {
  renders = 0;
  publishCurrentProjectId("p");
  useGlobalHistoryStore.getState().clear();
  useCodexStore.setState({
    entries: [self, row("other", "ミナ")],
    completionTargets: [],
    selectedEntry: null,
    searchQuery: "",
    filterType: null,
  });
  io.listRelations.mockReset().mockResolvedValue([relation]);
  io.resolveHidden.mockReset().mockResolvedValue(new Set());
});
afterEach(() => publishCurrentProjectId(null));

describe("本物の store で項目の一覧が入れ替わる時", () => {
  it("保存と再読込の後に、描き直しと関係の読みが繰り返されない", async () => {
    const user = userEvent.setup();
    render(
      <Profiler id="connections" onRender={countRender}>
        <ConnectionsDialog entry={self} open onOpenChange={() => {}} />
      </Profiler>,
    );
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    await screen.findByText("直接つながっている");
    await settle();

    const expectStable = async (reads: number) => {
      await waitFor(() =>
        expect(io.listRelations).toHaveBeenCalledTimes(reads),
      );
      await screen.findByText("直接つながっている");
      await settle();
      const settledRenders = renders;
      const settledResolves = io.resolveHidden.mock.calls.length;
      await settle();
      expect(renders).toBe(settledRenders);
      expect(io.resolveHidden).toHaveBeenCalledTimes(settledResolves);
      expect(io.listRelations).toHaveBeenCalledTimes(reads);
    };
    await expectStable(1);

    const beforeSave = useCodexStore.getState().entries;
    vi.mocked(updateCodexEntry).mockResolvedValue({
      ...row("other", "ミナ改", 1),
      __writeReceipt: {
        changeEventUid: "change-event-test",
        maintenanceTransactionId: "maintenance-transaction-test",
        undoJournalId: "undo-journal-test",
      },
    } as CodexEntryWriteResult);
    renders = 0;
    await act(async () => {
      await useCodexStore.getState().update("other", { name: "ミナ改" });
    });
    expect(useCodexStore.getState().entries).not.toBe(beforeSave);
    expect(screen.getByText("相手の項目：ミナ改")).toBeTruthy();
    await expectStable(2);

    const beforeReload = useCodexStore.getState().entries;
    vi.mocked(listCodexEntries).mockResolvedValue([
      row("self", "主人公"),
      row("other", "ミナ再読込", 2),
    ]);
    vi.mocked(listCodexMatchTargets).mockResolvedValue([]);
    renders = 0;
    await act(async () => {
      await useCodexStore.getState().loadEntries();
    });
    expect(useCodexStore.getState().entries).not.toBe(beforeReload);
    expect(screen.getByText("相手の項目：ミナ再読込")).toBeTruthy();
    await expectStable(3);
  });
});
