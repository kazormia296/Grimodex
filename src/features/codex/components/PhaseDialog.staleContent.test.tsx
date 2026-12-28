// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { toast } from "sonner";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import i18next from "@/lib/i18n";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { codexEntryPhases } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { PhaseDialog } from "./PhaseDialog";
import { TimelineTab } from "./TimelineTab";

const projectId = "phase-dialog-project";
const phase: CodexEntryPhase = {
  id: "phase-dialog-1",
  entryId: "entry-1",
  anchorNodeId: "scene-1",
  label: "Phase",
  summaryOverride: null,
  contentOverride:
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old body"}]}]}',
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

let persistedPhase: CodexEntryPhase;
let phaseWrites: Record<string, unknown>[] = [];
/** 書込みが済んで、画面が読み直すまでの間に起きる外の変更。 */
let afterPhaseWrite: (() => void) | null = null;

function installDatabaseBoundary() {
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args?: { sql?: string; payload?: Record<string, unknown> },
    ) => {
      if (command === "db_execute") {
        const sql = args?.sql ?? "";
        if (/^select "project_id" from "codex_entries"/.test(sql)) {
          return { ok: true, value: { rows: [{ project_id: projectId }] } };
        }
        if (/from "codex_entry_phases"/.test(sql)) {
          const row: Record<string, unknown> = {};
          for (const [key, column] of Object.entries(
            getTableColumns(codexEntryPhases),
          )) {
            row[column.name] =
              persistedPhase[key as keyof CodexEntryPhase] ?? null;
          }
          return { ok: true, value: { rows: [row] } };
        }
        return { ok: true, value: { rows: [] } };
      }
      if (command === "codex_mutate") {
        const payload = args?.payload ?? {};
        if (payload.operation === "phase.update") {
          phaseWrites.push(payload);
          if (payload.baseVersion !== persistedPhase.version) {
            return { ok: false, error: "version conflict" };
          }
          persistedPhase = {
            ...persistedPhase,
            ...(typeof payload.label === "string"
              ? { label: payload.label }
              : {}),
            ...(typeof payload.anchorNodeId === "string"
              ? { anchorNodeId: payload.anchorNodeId }
              : {}),
            ...(typeof payload.contextModeOverride === "string" ||
            payload.contextModeOverride === null
              ? { contextModeOverride: payload.contextModeOverride }
              : {}),
            ...(typeof payload.summaryOverride === "string" ||
            payload.summaryOverride === null
              ? { summaryOverride: payload.summaryOverride }
              : {}),
            ...(typeof payload.contentOverride === "string" ||
            payload.contentOverride === null
              ? { contentOverride: payload.contentOverride }
              : {}),
            version: persistedPhase.version + 1,
          };
          const written = {
            version: persistedPhase.version,
            maintenanceTransactionId: "phase-dialog-write",
          };
          afterPhaseWrite?.();
          afterPhaseWrite = null;
          return { ok: true, value: written };
        }
        return { ok: true, value: null };
      }
      return { ok: true, value: null };
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function preparePhase(opened: CodexEntryPhase) {
  persistedPhase = { ...opened };
  phaseWrites = [];
  installDatabaseBoundary();
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/phase-dialog.gdx", openRevision: 1 });
  usePhaseStore.getState().resetForProject();
  usePhaseStore.setState({
    phasesByEntry: { [opened.entryId]: [opened] },
    sceneTimeIndex: buildSceneTimeIndex([
      {
        id: "scene-1",
        projectId,
        parentId: null,
        nodeType: "scene",
        sortOrder: "a0",
      } as never,
    ]),
  });
  useTreeStore.setState({
    nodes: [{ id: "scene-1", nodeType: "scene", title: "Scene" } as never],
  });
}

async function openDialog(opened: CodexEntryPhase) {
  preparePhase(opened);
  render(
    <TimelineTab
      entry={
        {
          id: phase.entryId,
          projectId,
          type: "character",
          name: "N",
          content: "{}",
        } as never
      }
    />,
  );
  await waitFor(() => expect(screen.getByText(opened.label)).toBeTruthy());
  fireEvent.click(
    screen
      .getAllByRole("button")
      .find((button) => button.querySelector(".lucide-pencil"))!,
  );
}

const dialogOpen = () =>
  screen.queryByTestId("phase-dialog-ai-exposure") !== null;
const saveButton = () => screen.getByRole("button", { name: /保存|Save/ });
const submit = () =>
  act(async () => {
    fireEvent.click(saveButton());
  });
const editSummary = (value: string) => {
  fireEvent.click(screen.getAllByRole("checkbox")[0]!);
  fireEvent.change(screen.getByPlaceholderText("このフェーズ以降の概要..."), {
    target: { value },
  });
};
const chooseExposure = (value: string) =>
  fireEvent.change(screen.getByTestId("phase-dialog-ai-exposure-select"), {
    target: { value },
  });
/** AI や MCP、Undo が行を書き換える。`reload` で画面の store も読み直す。 */
const changeElsewhere = (
  change: Partial<CodexEntryPhase>,
  { reload = true } = {},
) => {
  persistedPhase = {
    ...persistedPhase,
    ...change,
    version: persistedPhase.version + 1,
  };
  if (reload) {
    act(() =>
      usePhaseStore.setState({
        phasesByEntry: { [phase.entryId]: [{ ...persistedPhase }] },
      }),
    );
  }
};
const visible: CodexEntryPhase = { ...phase, contextModeOverride: "always" };
const hiddenElsewhere = {
  contextModeOverride: "hidden",
  label: "Hidden phase",
};

describe("PhaseDialog：概要の変更と照合した行", () => {
  beforeEach(() => useGlobalHistoryStore.getState().clear());

  // 年表は一覧が無いと読み込み表示になるため、窓だけを開いたままにする。
  function openWithoutList() {
    const opened = { ...phase, version: 7 };
    preparePhase(opened);
    const onClose = vi.fn();
    render(
      <PhaseDialog entryId={opened.entryId} phase={opened} onClose={onClose} />,
    );
    act(() => usePhaseStore.setState({ phasesByEntry: {} }));
    return onClose;
  }

  it("一覧が消えた後に外で概要が変われば、競合を知らせ、窓と入力を残す", async () => {
    const error = vi.spyOn(toast, "error");
    const onClose = openWithoutList();
    changeElsewhere({ summaryOverride: "external" }, { reload: false });
    editSummary("my draft");
    await submit();

    expect(phaseWrites).toHaveLength(1);
    expect.soft(phaseWrites[0]?.baseVersion).toBe(7);
    expect.soft(persistedPhase).toMatchObject({
      version: 8,
      summaryOverride: "external",
    });
    expect.soft(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
    expect.soft(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("my draft")).toBeTruthy();
  });

  it("一覧が無くても開いた時の版なら一度保存でき、Undo と Redo が通る", async () => {
    const onClose = openWithoutList();
    editSummary("  changed  ");
    await submit();

    expect(onClose).toHaveBeenCalledOnce();
    expect(phaseWrites).toMatchObject([
      { baseVersion: 7, summaryOverride: "changed" },
    ]);
    await useGlobalHistoryStore.getState().undo();
    expect(persistedPhase).toMatchObject({ version: 9, summaryOverride: null });
    await useGlobalHistoryStore.getState().redo();
    expect(persistedPhase).toMatchObject({
      version: 10,
      summaryOverride: "changed",
    });
  });

  async function restoreSummaryCheck(summaryOverride: string) {
    await openDialog({ ...phase, summaryOverride });
    const checkbox = screen.getAllByRole("checkbox")[0]!;
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
  }

  it.each([null, "external"])(
    "チェックを戻した概要が外で %s に変われば、ほかの項目も保存せず競合を知らせる",
    async (summaryOverride) => {
      const error = vi.spyOn(toast, "error");
      await restoreSummaryCheck("summary");
      changeElsewhere({ summaryOverride });
      if (summaryOverride === null) {
        fireEvent.click(screen.getAllByRole("checkbox")[1]!);
      } else {
        chooseExposure("always");
      }
      await submit();

      expect.soft(phaseWrites).toHaveLength(0);
      expect.soft(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
      expect.soft(dialogOpen()).toBe(true);
      expect(screen.queryByDisplayValue("summary")).toBeTruthy();
    },
  );

  /** 出典の印がある 1 段落の概要の文書。 */
  const markedSummary = (text: string, source: "human" | "ai") =>
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text,
              marks: [{ type: "authorship", attrs: { source } }],
            },
          ],
        },
      ],
    });
  const summaryField = () =>
    screen.getByPlaceholderText("このフェーズ以降の概要...");
  const typeSummaryText = (value: string) =>
    fireEvent.change(summaryField(), { target: { value } });

  it.each([
    ["末尾に空白を足す", "summary", "summary  "],
    ["末尾に空白がある文へ、さらに足す", "summary  ", "summary    "],
    ["前後の空白を消す", "  summary  ", "summary"],
    ["前後に空白を足す", "summary", "  summary  "],
  ])(
    "表示文の前後の空白だけを変えた概要は送らない：%s",
    async (_name, text, typed) => {
      const stored = markedSummary(text, "human");
      await openDialog({ ...phase, summaryOverride: stored });
      typeSummaryText(typed);
      await submit();

      expect(phaseWrites).toHaveLength(0);
      expect(persistedPhase.summaryOverride).toBe(stored);
      expect(dialogOpen()).toBe(false);
    },
  );

  it.each([
    ["末尾に空白を足しただけ", ["summary  "]],
    ["打って元の文へ戻した", ["other", "summary"]],
    ["文を変えた", ["summary and more"]],
  ])(
    "打っている間に出典だけが変われば、競合を知らせて書かない：%s",
    async (_name, edits) => {
      const error = vi.spyOn(toast, "error");
      await openDialog({
        ...phase,
        summaryOverride: markedSummary("summary", "human"),
      });
      edits.forEach(typeSummaryText);
      const outside = markedSummary("summary", "ai");
      changeElsewhere({ summaryOverride: outside });
      await submit();

      expect.soft(phaseWrites).toHaveLength(0);
      expect.soft(persistedPhase.summaryOverride).toBe(outside);
      expect.soft(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
      expect.soft(dialogOpen()).toBe(true);
      expect(summaryField()).toHaveValue(edits.at(-1));
    },
  );

  it.each([
    ["概要なしの段階が明示の空に", null, ""],
    ["明示の空の段階が概要なしに", "", null],
  ])(
    "打っている間に%s変われば、競合を知らせて書かない",
    async (_name, opened, outside) => {
      const error = vi.spyOn(toast, "error");
      await openDialog({ ...phase, summaryOverride: opened });
      // 触った後、開いた時の状態へ戻す。
      if (opened === null) {
        const checkbox = screen.getAllByRole("checkbox")[0]!;
        fireEvent.click(checkbox);
        fireEvent.click(checkbox);
      } else {
        typeSummaryText("x");
        typeSummaryText("");
      }
      changeElsewhere({ summaryOverride: outside });
      await submit();

      expect.soft(phaseWrites).toHaveLength(0);
      expect.soft(persistedPhase.summaryOverride).toBe(outside);
      expect.soft(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
      expect(dialogOpen()).toBe(true);
    },
  );

  it("戻した概要が外で変わっていなければ、本文の上書きだけを外せる", async () => {
    await restoreSummaryCheck("summary");
    fireEvent.click(screen.getAllByRole("checkbox")[1]!);
    await submit();

    expect(phaseWrites).toMatchObject([{ contentOverride: null }]);
    expect(phaseWrites[0]).not.toHaveProperty("summaryOverride");
    expect(dialogOpen()).toBe(false);
  });

  it.each(["  summary  ", summaryDocFromPlain("summary")])(
    "概要のチェックを外して戻したら、別の変更に概要を混ぜない：%s",
    async (summaryOverride) => {
      await restoreSummaryCheck(summaryOverride);
      chooseExposure("always");
      await submit();

      expect(phaseWrites).toMatchObject([{ contextModeOverride: "always" }]);
      expect(phaseWrites[0]).not.toHaveProperty("summaryOverride");
      expect(persistedPhase.summaryOverride).toBe(summaryOverride);
    },
  );

  it.each([
    ["出典の印がある文書", markedSummary("summary", "human")],
    ["前後に空白がある出典の印の文書", markedSummary("  summary  ", "ai")],
  ])(
    "概要のチェックを外して戻すだけなら書かない：%s",
    async (_name, stored) => {
      await restoreSummaryCheck(stored);
      await submit();

      expect(phaseWrites).toHaveLength(0);
      expect(persistedPhase.summaryOverride).toBe(stored);
      expect(dialogOpen()).toBe(false);
    },
  );

  it("継承からチェックを入れた空の概要は明示の空文字を一度送る", async () => {
    await openDialog(phase);
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    await submit();

    expect(phaseWrites).toMatchObject([{ summaryOverride: "" }]);
    expect(persistedPhase.summaryOverride).toBe("");
  });

  it("照合行と明示版は同じ版でも併用できない", async () => {
    preparePhase(phase);
    const result = await usePhaseStore
      .getState()
      .updatePhase(
        phase.id,
        { summaryOverride: "edited" },
        { comparedRow: phase, baseVersion: phase.version },
      );
    expect(result).toBeNull();
    expect(phaseWrites).toHaveLength(0);
  });

  it("updatePhase は一覧でなく照合行の版と概要で書込み・履歴を作り、中央に通知する", async () => {
    preparePhase(phase);
    changeElsewhere({ summaryOverride: "compared" }, { reload: false });
    const reload = vi.spyOn(
      useExternalWriteStore.getState(),
      "bumpReloadNonce",
    );
    await usePhaseStore
      .getState()
      .updatePhase(
        phase.id,
        { summaryOverride: "edited" },
        { comparedRow: persistedPhase },
      );

    expect(phaseWrites).toMatchObject([{ baseVersion: 1 }]);
    expect(reload).toHaveBeenCalledWith({
      kind: "codex",
      id: phase.entryId,
      phaseId: phase.id,
    });
    await useGlobalHistoryStore.getState().undo();
    expect(persistedPhase.summaryOverride).toBe("compared");
    await useGlobalHistoryStore.getState().redo();
    expect(persistedPhase.summaryOverride).toBe("edited");
  });
});

describe("PhaseDialog：開いている間に出し方が hidden に変わる", () => {
  it("触れていない項目は送らず、概要だけを直しても hidden と名前は残る", async () => {
    await openDialog(visible);
    changeElsewhere(hiddenElsewhere);
    editSummary("summary only");
    await submit();

    expect(persistedPhase).toMatchObject({
      ...hiddenElsewhere,
      summaryOverride: "summary only",
    });
    expect(phaseWrites).toHaveLength(1);
    expect(phaseWrites[0]).not.toHaveProperty("contextModeOverride");
    expect(phaseWrites[0]).not.toHaveProperty("label");
    expect(phaseWrites[0]).not.toHaveProperty("anchorNodeId");
    expect(dialogOpen()).toBe(false);
  });

  it("何も変えずに保存すると、書かずに閉じる", async () => {
    await openDialog(visible);
    changeElsewhere(hiddenElsewhere);
    await submit();

    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase).toMatchObject(hiddenElsewhere);
    expect(dialogOpen()).toBe(false);
  });

  const exposure = () =>
    screen.getByTestId("phase-dialog-ai-exposure-select") as HTMLSelectElement;
  const labelField = () =>
    screen.getByPlaceholderText(/追放後/) as HTMLInputElement;

  it("触っていない項目は、開いたままでも今の値を表示する", async () => {
    await openDialog(visible);
    expect(exposure().value).toBe("always");
    changeElsewhere(hiddenElsewhere);
    expect(exposure().value).toBe("hidden");
    expect(labelField().value).toBe("Hidden phase");
  });

  it("追従しても打っている欄の文字は消えず、打った項目がほかでも変わっていれば拒む", async () => {
    await openDialog(visible);
    fireEvent.change(labelField(), { target: { value: "typing" } });
    changeElsewhere(hiddenElsewhere);
    expect(labelField().value).toBe("typing");
    expect(exposure().value).toBe("hidden");
    await submit();

    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase).toMatchObject(hiddenElsewhere);
    expect(dialogOpen()).toBe(true);
  });

  it("打っている概要は残り、ほかで変わっていない項目なら hidden を保って保存する", async () => {
    await openDialog(visible);
    editSummary("typing summary");
    changeElsewhere(hiddenElsewhere);
    expect(screen.getByDisplayValue("typing summary")).toBeTruthy();
    expect(exposure().value).toBe("hidden");
    await submit();

    expect(persistedPhase).toMatchObject({
      ...hiddenElsewhere,
      summaryOverride: "typing summary",
    });
  });

  it("追従した表示を見てから選び直した値は、保存する", async () => {
    await openDialog(visible);
    changeElsewhere(hiddenElsewhere);
    chooseExposure("always");
    await submit();

    expect(persistedPhase).toMatchObject({
      contextModeOverride: "always",
      label: "Hidden phase",
    });
    expect(dialogOpen()).toBe(false);
  });

  it("開いている間に段階が一覧から消えたら、開いた時の写しで書かない", async () => {
    await openDialog(visible);
    chooseExposure("mentioned");
    // 削除を読み直した後、画面の知らない所で hidden のまま復元される。
    persistedPhase = {
      ...persistedPhase,
      contextModeOverride: "hidden",
      version: persistedPhase.version + 2,
    };
    act(() =>
      usePhaseStore.setState({
        phasesByEntry: {
          [phase.entryId]: [{ ...phase, id: "phase-other", label: "Other" }],
        },
      }),
    );
    await submit();

    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase.contextModeOverride).toBe("hidden");
    expect(dialogOpen()).toBe(true);
  });

  it("出し方の上書きが無い段階で選んだ値を保存する", async () => {
    await openDialog(phase);
    chooseExposure("hidden");
    await submit();

    expect(persistedPhase.contextModeOverride).toBe("hidden");
    expect(dialogOpen()).toBe(false);
  });

  it("窓でも出し方を変えていたら、上書きせずに知らせ、窓を残す", async () => {
    const error = vi.spyOn(toast, "error");
    await openDialog(visible);
    chooseExposure("mentioned");
    changeElsewhere(hiddenElsewhere);
    await submit();

    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase).toMatchObject(hiddenElsewhere);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Phase"));
    expect(dialogOpen()).toBe(true);
  });

  it("画面が読み直す前でも、版の不一致で拒んで知らせ、窓を残す", async () => {
    const error = vi.spyOn(toast, "error");
    await openDialog(visible);
    changeElsewhere(hiddenElsewhere, { reload: false });
    editSummary("summary only");
    await submit();

    expect(persistedPhase).toMatchObject({
      ...hiddenElsewhere,
      summaryOverride: null,
    });
    expect(error).toHaveBeenCalled();
    expect(dialogOpen()).toBe(true);
  });
});

describe("段階の更新の Undo と Redo は、間に入った外の変更を戻さない", () => {
  const hide = () => {
    persistedPhase = {
      ...persistedPhase,
      contextModeOverride: "hidden",
      version: persistedPhase.version + 1,
    };
  };
  const chooseMentioned = () =>
    act(async () => {
      await usePhaseStore
        .getState()
        .updatePhase(phase.id, { contextModeOverride: "mentioned" });
    });
  const replay = (direction: "undo" | "redo") =>
    act(async () => {
      await useGlobalHistoryStore.getState()[direction]();
    });

  beforeEach(() => useGlobalHistoryStore.getState().clear());

  it("保存の直後に hidden になった段階を、Undo が戻さない", async () => {
    await openDialog(visible);
    afterPhaseWrite = hide;
    await chooseMentioned();
    await replay("undo");

    expect(persistedPhase.contextModeOverride).toBe("hidden");
  });

  it("Undo の直後に hidden になった段階を、Redo が戻さない", async () => {
    await openDialog(visible);
    await chooseMentioned();
    afterPhaseWrite = hide;
    await replay("undo");
    await replay("redo");

    expect(persistedPhase.contextModeOverride).toBe("hidden");
  });

  it("間に何も無ければ Undo と Redo は通る", async () => {
    await openDialog(visible);
    await chooseMentioned();
    await replay("undo");
    expect(persistedPhase.contextModeOverride).toBe("always");
    await replay("redo");
    expect(persistedPhase.contextModeOverride).toBe("mentioned");
  });
});

// 実物の store と DB の境界を通す（年表タブの鉛筆から開く）。
describe("PhaseDialog stale content", () => {
  it("本文の遅延保存が先に完了したあと、要約だけを編集して保存しても増えた本文を残す", async () => {
    await openDialog(phase);

    // ダイアログを開いている間に、先に打った本文の保存が着く。
    const appendedBody =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"old body + typed text"}]}]}';
    await act(async () => {
      await usePhaseStore
        .getState()
        .updatePhase(
          phase.id,
          { contentOverride: appendedBody },
          { baseVersion: phase.version },
        );
    });

    fireEvent.click(screen.getAllByRole("checkbox")[0]);
    fireEvent.change(screen.getByPlaceholderText("このフェーズ以降の概要..."), {
      target: { value: "summary only" },
    });
    fireEvent.click(screen.getByRole("button", { name: /保存|Save/ }));

    await waitFor(() =>
      expect(persistedPhase.summaryOverride).toBe("summary only"),
    );
    expect(persistedPhase.contentOverride).toBe(appendedBody);
  });
});
