// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { collectQuiescenceProviderRecovery } from "@/lib/quiescenceProviders";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { InlineSynopsisEditor } from "./InlineSynopsisEditor";
import {
  _resetPendingSynopsisSavesForTests,
  flushPendingSynopsisSaves,
  settleAndHoldClosedSynopses,
} from "./pendingSynopsisSaves";

/** 項目の行。画面の store と同じ規則で、値が違えば断る。 */
const db = vi.hoisted(() => ({
  row: {} as Record<string, string | null>,
  broken: false,
  missing: false,
}));
vi.mock("@/features/tree/api", () => ({
  updateNode: vi.fn(
    async (
      _id: string,
      patch: Record<string, string | null>,
      options?: { expectedFields?: Record<string, string | null> },
    ) => {
      if (db.broken) throw new Error("disk");
      if (db.missing) return undefined;
      for (const [key, value] of Object.entries(options?.expectedFields ?? {}))
        if (db.row[key] !== value)
          throw new Error("TREE_NODE_VERSION_MISMATCH: version conflict");
      Object.assign(db.row, patch);
      return { ...db.row, updatedAt: "2027-01-01T00:00:00Z" };
    },
  ),
  treeWriteReceipt: vi.fn(() => undefined),
  historyWriteContext: vi.fn(() => undefined),
}));
vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  getRecorderSessionId: () => "session",
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const kinds = {
  あらすじ: { field: "synopsis", update: "updateSynopsis" },
  狙い: { field: "intent", update: "updateIntent" },
} as const;
type Kind = keyof typeof kinds;

function Field({ kind, click }: { kind: Kind; click?: boolean }) {
  const node = useTreeStore((state) => state.nodes[0]);
  const updateIntent = useTreeStore((state) => state.updateIntent);
  return (
    <InlineSynopsisEditor
      nodeId="s1"
      synopsis={node[kinds[kind].field] ?? null}
      onSave={
        kind === "狙い" ? (...args) => updateIntent("s1", ...args) : undefined
      }
      alwaysEditing={!click}
    />
  );
}

const field = () => screen.getByRole("textbox");
const question = (kind: Kind) =>
  `保存できていない${kind}があります。どちらを使うか選んでください。`;
const use = (kind: Kind) =>
  screen.findByRole("button", { name: `保存できていない${kind}を使う` });
const keepSaved = (kind: Kind) =>
  screen.findByRole("button", { name: `保存済みの${kind}のままにする` });
const kept = () =>
  collectQuiescenceProviderRecovery().map(
    (item) => (item as { value?: string }).value,
  );
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });
const flush = () => act(() => flushPendingSynopsisSaves());

/** 欄で打った文が保存できないまま、欄が閉じる。 */
async function leaveUnsaved(text: string, kind: Kind) {
  db.broken = true;
  const view = render(<Field kind={kind} />);
  type(text);
  view.unmount();
  await expect(flushPendingSynopsisSaves()).rejects.toThrow();
  db.broken = false;
}
/** ツリーの読み直しで、項目の値が変わる。 */
const reloadAs = (text: string, kind: Kind) =>
  act(() => {
    const field = kinds[kind].field;
    db.row[field] = text;
    useTreeStore.setState(({ nodes: [node] }) => ({
      nodes: [{ ...node, [field]: text }],
    }));
  });
/** ほかの口（AI など）が、項目の値を書く。 */
const writeElsewhere = (text: string, kind: Kind) =>
  act(async () => {
    await useTreeStore.getState()[kinds[kind].update]("s1", text);
  });

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  vi.clearAllMocks();
  _resetPendingSynopsisSavesForTests();
  db.broken = false;
  db.missing = false;
  db.row = { id: "s1", synopsis: "船を見送る", intent: "船を見送る" };
  useGlobalHistoryStore.getState().clear();
  useTreeStore.setState({
    projectId: "proj-test",
    nodes: [
      makeNodeData({
        id: "s1",
        synopsis: "船を見送る",
        intent: "船を見送る",
      }),
    ],
  });
});
afterEach(() => {
  cleanup();
  _resetPendingSynopsisSavesForTests();
});

describe.each(Object.keys(kinds) as Kind[])(
  "保存できなかった%sがあり、項目の値がほかで変わった時",
  (kind) => {
    const saved = () => db.row[kinds[kind].field];
    beforeEach(async () => {
      await leaveUnsaved("船に乗る", kind);
      await writeElsewhere("霧が出る", kind);
    });

    it("今の値を欄に見せ、持っている文をその上で選ばせる", async () => {
      render(<Field kind={kind} />);
      expect(field()).toHaveValue("霧が出る");
      expect(await screen.findByRole("status")).toHaveTextContent(
        question(kind),
      );
      expect(screen.getByText("「船に乗る」")).toBeVisible();
      expect(saved()).toBe("霧が出る");
      expect(kept()).toEqual(["船に乗る"]);
    });

    it("保存できていない文を使うと保存し、取り消しで前の値になる", async () => {
      render(<Field kind={kind} />);
      await act(async () => fireEvent.click(await use(kind)));
      expect(field()).toHaveValue("船に乗る");
      expect(saved()).toBe("船に乗る");
      expect(screen.queryByRole("status")).toBeNull();
      await expect(flush()).resolves.toBeUndefined();
      await act(() => useGlobalHistoryStore.getState().undo());
      expect(saved()).toBe("霧が出る");
      expect(field()).toHaveValue("霧が出る");
    });

    it("保存済みのままにすると、持っていた文を捨てる", async () => {
      render(<Field kind={kind} />);
      fireEvent.click(await keepSaved(kind));
      expect(screen.queryByRole("status")).toBeNull();
      expect(field()).toHaveValue("霧が出る");
      await expect(flush()).resolves.toBeUndefined();
      expect(saved()).toBe("霧が出る");
      expect(kept()).toEqual([]);
    });

    it("選ぶ間に打った文は、先に保存してから替え、取り消しでその文になる", async () => {
      render(<Field kind={kind} />);
      const button = await use(kind);
      type("霧が晴れる");
      await act(async () => fireEvent.click(button));
      expect(saved()).toBe("船に乗る");
      await act(() => useGlobalHistoryStore.getState().undo());
      expect(saved()).toBe("霧が晴れる");
    });

    it("使うと選んだ文の保存に失敗しても、欄に見せたまま持つ", async () => {
      render(<Field kind={kind} />);
      const button = await use(kind);
      db.broken = true;
      vi.mocked(toast.error).mockClear();
      await act(async () => fireEvent.click(button));
      expect(field()).toHaveValue("船に乗る");
      expect(toast.error).toHaveBeenCalledOnce();
      expect(saved()).toBe("霧が出る");
      expect(kept()).toEqual(["船に乗る"]);
      db.broken = false;
      await expect(flush()).resolves.toBeUndefined();
      expect(saved()).toBe("船に乗る");
    });

    it("2 つ持っている時は新しい物から 1 つずつ選び、前の選択を変えない", async () => {
      await leaveUnsaved("船を降りる", kind);
      await writeElsewhere("雨が降る", kind);
      render(<Field kind={kind} />);
      const first = await use(kind);
      expect(screen.getByText("「船を降りる」")).toBeVisible();
      await act(async () => fireEvent.click(first));
      expect(saved()).toBe("船を降りる");
      expect(screen.getByText("「船に乗る」")).toBeVisible();
      fireEvent.click(await keepSaved(kind));
      await expect(flush()).resolves.toBeUndefined();
      expect(saved()).toBe("船を降りる");
      expect(field()).toHaveValue("船を降りる");
    });

    it.each(["使う", "保存済みのまま"])(
      "%sを続けて押した 2 度目は、同じ場所に出た次の文を選ばない",
      async (pressed) => {
        await leaveUnsaved("船を降りる", kind);
        await writeElsewhere("雨が降る", kind);
        render(<Field kind={kind} />);
        const button = pressed === "使う" ? use : keepSaved;
        const first = await button(kind);
        await act(async () => fireEvent.click(first, { detail: 1 }));
        const second = await button(kind);
        await act(async () => fireEvent.click(second, { detail: 2 }));
        expect(screen.getByText("「船に乗る」")).toBeVisible();
        expect(kept()).toEqual(["船に乗る"]);
        await act(async () => fireEvent.click(second, { detail: 1 }));
        expect(screen.queryByRole("status")).toBeNull();
        expect(saved()).toBe(pressed === "使う" ? "船に乗る" : "雨が降る");
      },
    );

    it("打つ前の値を打ち直しても選ばせ、次に開いた欄へそのまま入れない", async () => {
      const view = render(<Field kind={kind} />);
      await use(kind);
      type("船を見送る");
      await expect(flush()).rejects.toThrow();
      expect(saved()).toBe("船を見送る");
      expect(screen.getByText("「船に乗る」")).toBeVisible();
      view.unmount();
      render(<Field kind={kind} />);
      expect(field()).toHaveValue("船を見送る");
      await use(kind);
      expect(saved()).toBe("船を見送る");
    });

    it("選ぶ間に同じ文を打って保存すれば、選ばせるのをやめる", async () => {
      render(<Field kind={kind} />);
      await use(kind);
      type("船に乗る");
      await flush();
      expect(screen.queryByRole("status")).toBeNull();
      expect(saved()).toBe("船に乗る");
      expect(kept()).toEqual([]);
    });

    it("キーボードで選ぶと焦点を欄へ移し、押し続けた分では次の文を選ばない", async () => {
      await leaveUnsaved("船を降りる", kind);
      await writeElsewhere("雨が降る", kind);
      const user = userEvent.setup();
      render(<Field kind={kind} click />);
      await user.click(screen.getByText("雨が降る"));
      (await keepSaved(kind)).focus();
      await user.keyboard("{Enter}");
      expect(field()).toHaveFocus();
      fireEvent.keyDown(field(), { key: "Enter", repeat: true });
      await act(async () => {});
      expect(field()).toHaveValue("雨が降る");
      expect(screen.getByText("「船に乗る」")).toBeVisible();
      expect(kept()).toEqual(["船に乗る"]);
      fireEvent.keyDown(field(), { key: "Enter" });
      await act(async () => {});
      expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("ボタンの上で Escape を押すと、選ばずに欄を閉じ、文を持ったままにする", async () => {
      const user = userEvent.setup();
      render(<Field kind={kind} click />);
      await user.click(screen.getByText("霧が出る"));
      (await use(kind)).focus();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(saved()).toBe("霧が出る");
      expect(kept()).toEqual(["船に乗る"]);
    });

    it("開いて打つ欄では、開いた時に選ばせ、ボタンを押しても閉じない", async () => {
      const user = userEvent.setup();
      render(<Field kind={kind} click />);
      expect(screen.queryByRole("status")).toBeNull();
      await user.click(screen.getByText("霧が出る"));
      await user.click(await use(kind));
      expect(field()).toHaveValue("船に乗る");
      expect(saved()).toBe("船に乗る");
      await act(async () => fireEvent.blur(field()));
      expect(screen.queryByRole("textbox")).toBeNull();
    });
  },
);

describe.each(Object.keys(kinds) as Kind[])(
  "保存できなかった%sがある時",
  (kind) => {
    it.each(["取り消し", "読み直し"])(
      "画面の%sで項目の値が変わった後も選ばせる",
      async (how) => {
        await writeElsewhere("霧が出る", kind);
        await leaveUnsaved("船に乗る", kind);
        if (how === "読み直し") reloadAs("船を見送る", kind);
        else await act(() => useGlobalHistoryStore.getState().undo());
        render(<Field kind={kind} />);
        expect(field()).toHaveValue("船を見送る");
        await act(async () => fireEvent.click(await use(kind)));
        expect(db.row[kinds[kind].field]).toBe("船に乗る");
        await expect(flush()).resolves.toBeUndefined();
      },
    );

    it("開いている欄でも、項目の値が変わった時に選ばせる", async () => {
      const view = render(<Field kind={kind} />);
      db.broken = true;
      const other = render(<Field kind={kind} />);
      fireEvent.change(screen.getAllByRole("textbox")[1], {
        target: { value: "船に乗る" },
      });
      other.unmount();
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      db.broken = false;
      expect(screen.queryByRole("status")).toBeNull();
      await writeElsewhere("霧が出る", kind);
      await use(kind);
      expect(field()).toHaveValue("霧が出る");
      view.unmount();
      expect(kept()).toEqual(["船に乗る"]);
    });

    it("項目の値が同じ文になれば、選ばせずに外す", async () => {
      await leaveUnsaved("船に乗る", kind);
      reloadAs("船に乗る", kind);
      render(<Field kind={kind} />);
      await act(async () => {});
      expect(screen.queryByRole("status")).toBeNull();
      expect(kept()).toEqual([]);
    });

    it("行が無くて書けなかった文は、画面の値が同じでも持つ", async () => {
      db.missing = true;
      const view = render(<Field kind={kind} />);
      type("船に乗る");
      view.unmount();
      await expect(flushPendingSynopsisSaves()).rejects.toThrow();
      reloadAs("船に乗る", kind);
      render(<Field kind={kind} />);
      await act(async () => {});
      expect(screen.queryByRole("status")).toBeNull();
      expect(kept()).toEqual(["船に乗る"]);
    });
  },
);

it("項目の値が打つ前と同じなら、選ばせずに欄へ見せる", async () => {
  await leaveUnsaved("船に乗る", "あらすじ");
  render(<Field kind="あらすじ" />);
  expect(field()).toHaveValue("船に乗る");
  await act(async () => {});
  expect(screen.queryByRole("status")).toBeNull();
});

it("自動では書かない文も、項目の値が打つ前と同じなら欄へ見せ、取り消せばそのまま持つ", async () => {
  await leaveUnsaved("船に乗る", "あらすじ");
  await settleAndHoldClosedSynopses("s1");
  render(<Field kind="あらすじ" click />);
  fireEvent.click(screen.getByText("船を見送る"));
  expect(field()).toHaveValue("船に乗る");
  expect(screen.queryByRole("status")).toBeNull();
  type("船に乗らない");
  fireEvent.keyDown(field(), { key: "Escape" });
  await expect(flushPendingSynopsisSaves()).rejects.toThrow();
  expect(db.row.synopsis).toBe("船を見送る");
  expect(kept()).toEqual(["船に乗る"]);
});
