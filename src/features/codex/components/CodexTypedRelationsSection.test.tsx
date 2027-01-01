// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import i18next from "@/lib/i18n";
import type { CodexEntry } from "../api";
import type { CodexRelationRow } from "../codexRelationApi";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? i18next.t(key, values) : key,
  }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const { entriesHolder } = vi.hoisted(() => ({
  entriesHolder: { entries: [] as CodexEntry[] },
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (s: { entries: CodexEntry[] }) => unknown) =>
    selector({ entries: entriesHolder.entries }),
}));

const { listForEntryMock, deleteMock, createMock, findExactMock } = vi.hoisted(
  () => ({
    listForEntryMock: vi.fn(),
    deleteMock: vi.fn(),
    createMock: vi.fn(),
    findExactMock: vi.fn(),
  }),
);
vi.mock("../codexRelationApi", () => ({
  listCodexRelationsForEntry: listForEntryMock,
  deleteCodexRelation: deleteMock,
  createCodexRelation: createMock,
  findCodexRelationExact: findExactMock,
}));

vi.mock("../CodexEntityRelationReviewDialog", () => ({
  CodexEntityRelationReviewDialog: () => null,
}));

import { toast } from "sonner";
import { CodexTypedRelationsSection } from "./CodexTypedRelationsSection";
import { notifyCodexRelationsChanged } from "../codexRelationEvents";

function entry(id: string, name: string): CodexEntry {
  return {
    id,
    projectId: "p1",
    type: "character",
    name,
  } as unknown as CodexEntry;
}

const self = entry("e1", "主人公");
const target = entry("e2", "相棒");

beforeEach(() => {
  vi.clearAllMocks();
  entriesHolder.entries = [self, target];
  listForEntryMock.mockResolvedValue([] as CodexRelationRow[]);
  findExactMock.mockResolvedValue(undefined);
  createMock.mockResolvedValue({} as CodexRelationRow);
});

describe("CodexTypedRelationsSection", () => {
  it("旗が閉じていれば分類の値と編集欄は出さない", async () => {
    listForEntryMock.mockResolvedValue([
      {
        id: "edge",
        projectId: "p1",
        fromCodexId: self.id,
        toCodexId: target.id,
        label: "姉妹",
        category: "家族",
        categorySource: "ai",
      },
    ]);
    render(<CodexTypedRelationsSection entry={self} />);
    expect(await screen.findByText("姉妹")).toBeInTheDocument();
    expect(screen.queryByText("家族")).toBeNull();
    expect(screen.queryByText("codex.connections.classify.edit")).toBeNull();
  });

  it("shows the add form even when there are no relations", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    expect(
      await screen.findByText("codex.relation.addTitle"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("codex.relation.targetLabel"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("codex-typed-relations-open-nir1-review"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("codex-typed-relation-target"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("codex-typed-relation-label"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("codex-typed-relation-add")).toBeInTheDocument();
  });

  it("does not reload relations for notifications from another project", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await waitFor(() => expect(listForEntryMock).toHaveBeenCalledTimes(1));

    notifyCodexRelationsChanged("p2");
    await Promise.resolve();

    expect(listForEntryMock).toHaveBeenCalledTimes(1);

    notifyCodexRelationsChanged("p1");
    expect(listForEntryMock).toHaveBeenCalledTimes(2);
  });

  it("作品が変わったら前の作品の購読を外す", async () => {
    const otherProjectEntry = { ...self, projectId: "p2" };
    const { rerender, unmount } = render(
      <CodexTypedRelationsSection entry={self} />,
    );
    await waitFor(() => expect(listForEntryMock).toHaveBeenCalledTimes(1));

    rerender(<CodexTypedRelationsSection entry={otherProjectEntry} />);
    await waitFor(() => expect(listForEntryMock).toHaveBeenCalledTimes(2));

    act(() => notifyCodexRelationsChanged("p1"));
    expect(listForEntryMock).toHaveBeenCalledTimes(2);
    act(() => notifyCodexRelationsChanged("p2"));
    expect(listForEntryMock).toHaveBeenCalledTimes(3);

    unmount();
    act(() => notifyCodexRelationsChanged("p2"));
    expect(listForEntryMock).toHaveBeenCalledTimes(3);
  });

  it("does not let an older reload overwrite a newer result", async () => {
    let resolveOld!: (rows: CodexRelationRow[]) => void;
    let resolveNew!: (rows: CodexRelationRow[]) => void;
    listForEntryMock
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNew = resolve;
          }),
      );
    render(<CodexTypedRelationsSection entry={self} />);
    await waitFor(() => expect(listForEntryMock).toHaveBeenCalledTimes(1));

    act(() => notifyCodexRelationsChanged("p1"));
    act(() => notifyCodexRelationsChanged("p1"));
    await waitFor(() => expect(listForEntryMock).toHaveBeenCalledTimes(3));
    await act(async () => {
      resolveNew([
        {
          id: "new",
          projectId: "p1",
          fromCodexId: "e1",
          toCodexId: "e2",
          relationType: "friend",
          label: "新しい結果",
        },
      ] as CodexRelationRow[]);
    });
    expect(await screen.findByText("新しい結果")).toBeInTheDocument();

    await act(async () => {
      resolveOld([
        {
          id: "old",
          projectId: "p1",
          fromCodexId: "e1",
          toCodexId: "e2",
          relationType: "friend",
          label: "古い結果",
        },
      ] as CodexRelationRow[]);
    });
    expect(screen.getByText("新しい結果")).toBeInTheDocument();
    expect(screen.queryByText("古い結果")).not.toBeInTheDocument();
  });

  it("keeps a stable direct-review launcher on an existing relation row", async () => {
    listForEntryMock.mockResolvedValue([
      {
        id: "rel-1",
        projectId: "p1",
        fromCodexId: "e1",
        toCodexId: "e2",
        relationType: "friend",
        label: "友人",
      },
    ] as CodexRelationRow[]);
    render(<CodexTypedRelationsSection entry={self} />);
    expect(
      await screen.findByTestId("codex-typed-relation-row-rel-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("codex-typed-relation-prepare-rel-1"),
    ).toBeInTheDocument();
  });

  it("対象と関係名が揃うと、向きに合わせて読み方を表示する", async () => {
    const laika = entry("e1", "ライカ");
    entriesHolder.entries = [laika, entry("e2", "ベルカ")];
    render(<CodexTypedRelationsSection entry={laika} />);
    await screen.findByText("codex.relation.addTitle");
    const label = screen.getByTestId("codex-typed-relation-label");
    fireEvent.change(label, { target: { value: " 父 " } });
    expect(screen.queryByText(/はライカの/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId("codex-typed-relation-target"), {
      target: { value: "e2" },
    });
    expect(screen.getByText("ベルカはライカの父")).toBeInTheDocument();
    fireEvent.click(screen.getByText("codex.relation.directionIncoming"));
    expect(screen.getByText("ライカはベルカの父")).toBeInTheDocument();
    expect(screen.queryByText("ベルカはライカの父")).not.toBeInTheDocument();
    fireEvent.change(label, { target: { value: "館を管理している" } });
    expect(
      screen.getByText("ライカはベルカの館を管理している"),
    ).toBeInTheDocument();
    fireEvent.change(label, { target: { value: " " } });
    expect(screen.queryByText(/はベルカの/)).not.toBeInTheDocument();
    expect(createMock).not.toHaveBeenCalled();
  });

  it("requires a label before creating", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");

    fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
      target: { value: "e2" },
    });
    fireEvent.click(screen.getByText("codex.relation.add"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("codex.relation.labelRequired");
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it("creates an outgoing relation with from=self, to=target", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");

    fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
      target: { value: "e2" },
    });
    fireEvent.change(
      screen.getByPlaceholderText("codex.relation.labelPlaceholder"),
      { target: { value: "親友" } },
    );
    fireEvent.click(screen.getByText("codex.relation.add"));

    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith({
        projectId: "p1",
        fromCodexId: "e1",
        toCodexId: "e2",
        relationType: "親友",
        label: "親友",
      });
    });
    // reload は mount + 作成後 で 2 回
    expect(listForEntryMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("reverses from/to when direction is incoming", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");

    fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
      target: { value: "e2" },
    });
    fireEvent.click(screen.getByText("codex.relation.directionIncoming"));
    fireEvent.change(
      screen.getByPlaceholderText("codex.relation.labelPlaceholder"),
      { target: { value: "師匠" } },
    );
    fireEvent.click(screen.getByText("codex.relation.add"));

    await waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({ fromCodexId: "e2", toCodexId: "e1" }),
      );
    });
  });

  it("ignores a second submit while the first is still running", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");
    fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
      target: { value: "e2" },
    });
    fireEvent.change(
      screen.getByPlaceholderText("codex.relation.labelPlaceholder"),
      { target: { value: "親友" } },
    );
    const form = screen
      .getByText("codex.relation.add")
      .closest("form") as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(createMock).toHaveBeenCalledTimes(1);
  });

  it("accepts a new add after the previous one finished", async () => {
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");
    const form = screen
      .getByText("codex.relation.add")
      .closest("form") as HTMLFormElement;
    const fill = (value: string) => {
      fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
        target: { value: "e2" },
      });
      fireEvent.change(
        screen.getByPlaceholderText("codex.relation.labelPlaceholder"),
        { target: { value } },
      );
    };

    fill("親友");
    fireEvent.submit(form);
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByText("codex.relation.add")).not.toBeDisabled(),
    );

    fill("師匠");
    fireEvent.submit(form);
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
  });

  it("blocks exact duplicates", async () => {
    findExactMock.mockResolvedValue({ id: "dup" } as CodexRelationRow);
    render(<CodexTypedRelationsSection entry={self} />);
    await screen.findByText("codex.relation.addTitle");

    fireEvent.change(screen.getByLabelText("codex.relation.targetLabel"), {
      target: { value: "e2" },
    });
    fireEvent.change(
      screen.getByPlaceholderText("codex.relation.labelPlaceholder"),
      { target: { value: "親友" } },
    );
    fireEvent.click(screen.getByText("codex.relation.add"));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith("codex.relation.duplicate");
    });
    expect(createMock).not.toHaveBeenCalled();
  });
});
