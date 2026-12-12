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
import { codexEntryPhases } from "@/db/schema";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useTreeStore } from "@/features/tree/treeStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import type { CodexEntryPhase } from "../phaseApi";
import * as phaseApi from "../phaseApi";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { literal, marked, summaryCases } from "./phaseSummary.testSupport";
import { usePhaseStore } from "../phaseStore";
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
let failNextPhaseRead = false;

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
          if (failNextPhaseRead) {
            failNextPhaseRead = false;
            return { ok: false, error: "read after write" };
          }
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
          const written = { version: persistedPhase.version };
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

async function openDialog(opened: CodexEntryPhase) {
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

describe("Phase 概要の確定", () => {
  const field = () => screen.getByPlaceholderText("このフェーズ以降の概要...");
  const toggle = () => fireEvent.click(screen.getAllByRole("checkbox")[0]);
  const rename = () =>
    fireEvent.change(screen.getByDisplayValue(phase.label), {
      target: { value: "改" },
    });
  const stored = () => usePhaseStore.getState().phasesByEntry[phase.entryId][0];

  it.each(
    summaryCases.map((row) => ({ ...row, id: `D${row.kind}${row.result}` })),
  )(
    "$id 上書きの有無と平文で更新を決める",
    async ({ raw, plain, kind, result }) => {
      const update = vi.spyOn(phaseApi, "updatePhase");
      await openDialog({ ...phase, summaryOverride: raw });
      if (raw !== null) expect.soft(field()).toHaveValue(plain);
      const same = result === "=";
      const next = kind === "N" ? "" : kind === "E" ? null : literal;
      if (same) {
        toggle();
        toggle();
        rename();
      } else if (kind === "N" || kind === "E") toggle();
      else fireEvent.change(field(), { target: { value: `  ${literal}  ` } });
      await submit();
      expect(dialogOpen()).toBe(false);
      expect(persistedPhase).toMatchObject({
        label: same ? "改" : phase.label,
        summaryOverride: same ? raw : next,
        version: 1,
      });
      expect(stored()).toEqual(persistedPhase);
      const text = same ? plain : kind === "N" ? "" : `  ${literal}  `;
      const candidate = same
        ? kind === "P" || kind === "M"
          ? plain.trim()
          : undefined
        : next;
      expect(update).toHaveBeenCalledExactlyOnceWith(
        phase.id,
        {
          ...(same ? { label: "改" } : {}),
          ...(candidate !== undefined ? { summaryOverride: candidate } : {}),
        },
        {
          baseVersion: 0,
          ...(candidate !== undefined ? { skipUnchangedSummary: true } : {}),
          ...(typeof candidate === "string" ? { alsoSameSummary: text } : {}),
        },
      );
      if (same) expect(phaseWrites[0]).not.toHaveProperty("summaryOverride");
      else expect(phaseWrites[0]).toHaveProperty("summaryOverride", next);
      expect(
        useEditorSessionStore.getState().isDocumentDirty({
          kind: "codex",
          id: phase.entryId,
          phaseId: phase.id,
        }),
      ).toBe(false);
    },
  );

  it("T2 名前だけを直しても前後の空白と mark を残す", async () => {
    const raw = marked(" 甲 ");
    await openDialog({ ...phase, summaryOverride: raw });
    expect.soft(field()).toHaveValue(" 甲 ");
    rename();
    await submit();
    expect(phaseWrites[0]).not.toHaveProperty("summaryOverride");
    expect(persistedPhase).toMatchObject({
      label: "改",
      summaryOverride: raw,
      version: 1,
    });
    expect(stored()).toEqual(persistedPhase);
  });

  it("T5 改行の差だけなら書かずに閉じる", async () => {
    const raw = "甲\r\n乙\r丙";
    await openDialog({ ...phase, summaryOverride: raw });
    expect
      .soft(screen.getByText("summary →").parentElement?.textContent)
      .toContain("甲\n乙\n丙");
    fireEvent.change(field(), { target: { value: "仮" } });
    fireEvent.change(field(), { target: { value: "甲\n乙\n丙" } });
    await submit();
    expect(persistedPhase).toEqual({ ...phase, summaryOverride: raw });
    expect(stored()).toEqual(persistedPhase);
    expect(phaseWrites).toHaveLength(0);
    expect(dialogOpen()).toBe(false);
  });

  it.each([
    { raw: marked("A"), input: "A ", writes: 0 },
    { raw: marked("A "), input: "A ", writes: 0 },
    { raw: "A ", input: "A", writes: 1 },
  ])(
    "R4 trim 前後を保存行と比較する $raw → '$input'",
    async ({ raw, input, writes }) => {
      useGlobalHistoryStore.getState().clear();
      await openDialog({ ...phase, summaryOverride: raw });
      fireEvent.change(field(), { target: { value: "仮" } });
      fireEvent.change(field(), { target: { value: input } });
      await submit();
      expect(dialogOpen()).toBe(false);
      expect(persistedPhase).toMatchObject({
        summaryOverride: writes ? "A" : raw,
        version: writes,
      });
      expect(stored()).toEqual(persistedPhase);
      expect(phaseWrites).toHaveLength(writes);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(writes);
    },
  );

  it("R4 同じ表示を残してチェックを外すと継承を保存する", async () => {
    const update = vi.spyOn(phaseApi, "updatePhase");
    await openDialog({ ...phase, summaryOverride: marked("A") });
    expect(field()).toHaveValue("A");
    toggle();
    await submit();
    expect(dialogOpen()).toBe(false);
    expect(persistedPhase).toMatchObject({ summaryOverride: null, version: 1 });
    expect(stored()).toEqual(persistedPhase);
    expect(phaseWrites).toMatchObject([{ summaryOverride: null }]);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      phase.id,
      { summaryOverride: null },
      { baseVersion: 0, skipUnchangedSummary: true },
    );
  });

  it("r1 他で同じ平文が出典付きで保存されても生値の競合で閉じない", async () => {
    await openDialog({ ...phase, summaryOverride: marked("A") });
    fireEvent.change(field(), { target: { value: "B\n甲" } });
    const raw = marked("B\r\n甲");
    changeElsewhere({ summaryOverride: raw });
    await submit();
    expect(dialogOpen()).toBe(true);
    expect(field()).toHaveValue("B\n甲");
    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase).toMatchObject({ summaryOverride: raw, version: 1 });
    expect(stored()).toEqual(persistedPhase);
  });

  it("r1 他で同じ前後空白を持つ文が確定しても生値の競合で閉じない", async () => {
    await openDialog({ ...phase, summaryOverride: marked("A") });
    fireEvent.change(field(), { target: { value: " B " } });
    const raw = marked(" B ");
    changeElsewhere({ summaryOverride: raw });
    await submit();
    expect(dialogOpen()).toBe(true);
    expect(field()).toHaveValue(" B ");
    expect(phaseWrites).toHaveLength(0);
    expect(persistedPhase).toMatchObject({ summaryOverride: raw, version: 1 });
    expect(stored()).toEqual(persistedPhase);
  });

  it("T11 確定待ちに概要を打ち直しても閉じ、外で戻した hidden を再び解除しない", async () => {
    const update = vi.spyOn(phaseApi, "updatePhase");
    const raw = marked("A");
    await openDialog({
      ...phase,
      summaryOverride: raw,
      contextModeOverride: "hidden",
    });
    chooseExposure("always");
    afterPhaseWrite = () =>
      fireEvent.change(field(), { target: { value: "B" } });
    await submit();
    expect(persistedPhase).toMatchObject({
      contextModeOverride: "always",
      version: 1,
    });
    expect.soft(dialogOpen()).toBe(false);
    changeElsewhere({ contextModeOverride: "hidden" });
    if (dialogOpen()) await submit();
    expect.soft(persistedPhase).toMatchObject({
      contextModeOverride: "hidden",
      summaryOverride: raw,
      version: 2,
    });
    expect(stored()).toEqual(persistedPhase);
    expect.soft(phaseWrites).toHaveLength(1);
    expect(update).toHaveBeenCalledOnce();
  });

  it("T11 確定待ちに元へ戻した入力を再送せず、成功時に閉じる", async () => {
    await openDialog({ ...phase, summaryOverride: marked("A") });
    fireEvent.change(field(), { target: { value: "B" } });
    afterPhaseWrite = () => {
      fireEvent.change(field(), { target: { value: "A" } });
    };
    await submit();
    expect(persistedPhase).toMatchObject({ summaryOverride: "B", version: 1 });
    expect(phaseWrites).toHaveLength(1);
    expect(stored()).toEqual(persistedPhase);
    expect(dialogOpen()).toBe(false);
  });

  it("R3 書込み後の読取失敗で元の表示に戻して再確定しても版の拒否で閉じない", async () => {
    const error = vi.spyOn(toast, "error");
    await openDialog({ ...phase, summaryOverride: marked("A") });
    fireEvent.change(field(), { target: { value: "B" } });
    afterPhaseWrite = () => {
      failNextPhaseRead = true;
    };
    await submit();
    expect(dialogOpen()).toBe(true);
    expect(persistedPhase).toMatchObject({ summaryOverride: "B", version: 1 });
    expect(stored().summaryOverride).toBe(marked("A"));
    error.mockClear();
    fireEvent.change(field(), { target: { value: "A" } });
    await submit();
    expect(dialogOpen()).toBe(true);
    expect(field()).toHaveValue("A");
    expect(error).toHaveBeenCalledOnce();
    expect(phaseWrites).toMatchObject([
      { baseVersion: 0, summaryOverride: "B" },
      { baseVersion: 0, summaryOverride: "A" },
    ]);
    expect(stored()).toMatchObject({
      summaryOverride: marked("A"),
      version: 0,
    });
    expect(persistedPhase).toMatchObject({ summaryOverride: "B", version: 1 });
  });

  it("T6 年表と未編集欄は更新に追従し、更新前の文に戻すと保存する", async () => {
    await openDialog({ ...phase, summaryOverride: marked("前") });
    expect(field()).toHaveValue("前");
    expect(screen.getByText("「前」")).toBeVisible();
    changeElsewhere({ summaryOverride: marked(literal) });
    expect(field()).toHaveValue(literal);
    expect(screen.getByText(`「${literal}」`)).toBeVisible();
    fireEvent.change(field(), { target: { value: "前" } });
    await submit();
    expect(phaseWrites[0]).toHaveProperty("summaryOverride", "前");
    expect(persistedPhase).toMatchObject({ summaryOverride: "前", version: 2 });
    expect(stored()).toEqual(persistedPhase);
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
