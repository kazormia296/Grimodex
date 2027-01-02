// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  act,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  InlineSynopsisEditor,
  type InlineSynopsisEditorHandle,
} from "./InlineSynopsisEditor";
import { createRef } from "react";
import { toast } from "sonner";
import {
  collectQuiescenceProviderRecovery,
  flushQuiescenceProviderStage,
} from "@/lib/quiescenceProviders";
import {
  _resetPendingSynopsisSavesForTests,
  flushPendingSynopsisSaves,
  flushPendingSynopsisSavesForNode,
  hasPendingSynopsisSaveForNode,
  hasUnsavedOpenSynopsisForNode,
} from "./pendingSynopsisSaves";

const updateSynopsis = vi.fn().mockResolvedValue(undefined);

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ updateSynopsis }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => {
      const map: Record<string, string> = {
        "scenes.noSynopsis": "No synopsis",
      };
      return map[key] ?? fallback ?? key;
    },
  }),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  updateSynopsis.mockReset();
  updateSynopsis.mockResolvedValue(undefined);
  _resetPendingSynopsisSavesForTests();
});

afterEach(() => {
  _resetPendingSynopsisSavesForTests();
});

describe("InlineSynopsisEditor — click-to-edit mode", () => {
  it("displays synopsis text when provided", () => {
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    expect(screen.getByText("A hero departs.")).toBeInTheDocument();
  });

  it("displays placeholder when synopsis is null", () => {
    render(<InlineSynopsisEditor nodeId="s1" synopsis={null} />);
    expect(screen.getByText("No synopsis")).toBeInTheDocument();
  });

  it("enters edit mode on click", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    await user.click(screen.getByText("A hero departs."));
    expect(screen.getByRole("textbox")).toHaveValue("A hero departs.");
  });

  it("saves and exits on blur", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    await user.click(screen.getByText("A hero departs."));
    const ta = screen.getByRole("textbox");
    await user.clear(ta);
    await user.type(ta, "The hero returns.");
    await user.tab();
    await waitFor(() =>
      expect(updateSynopsis).toHaveBeenCalledWith("s1", "The hero returns."),
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("cancels and reverts on Escape", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    await user.click(screen.getByText("A hero departs."));
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "Changed text");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByText("A hero departs.")).toBeInTheDocument();
    expect(updateSynopsis).not.toHaveBeenCalled();
  });

  it("saves and exits on Enter (non-IME)", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    await user.click(screen.getByText("A hero departs."));
    const ta = screen.getByRole("textbox");
    await user.clear(ta);
    await user.type(ta, "The hero returns.");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(updateSynopsis).toHaveBeenCalledWith("s1", "The hero returns."),
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("does not call updateSynopsis when text is unchanged", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="A hero departs." />);
    await user.click(screen.getByText("A hero departs."));
    await user.tab();
    expect(updateSynopsis).not.toHaveBeenCalled();
  });

  it("suppresses Enter save during IME composition", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="Hello" />);
    await user.click(screen.getByText("Hello"));
    const ta = screen.getByRole("textbox");
    // Use fireEvent to trigger React's synthetic compositionstart handler
    fireEvent.compositionStart(ta);
    await user.keyboard("{Enter}");
    // Still in editing mode, no save
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(updateSynopsis).not.toHaveBeenCalled();
  });

  it("notifies onEditingChange when editing state changes", async () => {
    const user = userEvent.setup();
    const onEditingChange = vi.fn();
    render(
      <InlineSynopsisEditor
        nodeId="s1"
        synopsis="Text"
        onEditingChange={onEditingChange}
      />,
    );
    await user.click(screen.getByText("Text"));
    expect(onEditingChange).toHaveBeenCalledWith(true);
    await user.tab();
    await waitFor(() => expect(onEditingChange).toHaveBeenCalledWith(false));
  });

  it("exposes startEditing via ref", async () => {
    const ref = createRef<InlineSynopsisEditorHandle>();
    render(<InlineSynopsisEditor ref={ref} nodeId="s1" synopsis="Original" />);
    act(() => ref.current?.startEditing());
    expect(screen.getByRole("textbox")).toHaveValue("Original");
  });

  it("flushes a virtualized unmount and strict quiescence waits for it", async () => {
    const write = deferred<void>();
    updateSynopsis.mockReturnValueOnce(write.promise);
    const user = userEvent.setup();
    const { unmount } = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" />,
    );
    await user.click(screen.getByText("Original"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Draft before scroll" },
    });

    unmount();
    expect(updateSynopsis).toHaveBeenCalledTimes(1);
    expect(updateSynopsis).toHaveBeenCalledWith("s1", "Draft before scroll");

    let settled = false;
    const flush = flushQuiescenceProviderStage("scoped-mutations").then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    write.resolve();
    await flush;
    expect(settled).toBe(true);
  });

  it("does not double-save when blur is immediately followed by unmount", async () => {
    const write = deferred<void>();
    updateSynopsis.mockReturnValueOnce(write.promise);
    const user = userEvent.setup();
    const { unmount } = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" />,
    );
    await user.click(screen.getByText("Original"));
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "Latest value" } });

    fireEvent.blur(textarea);
    expect(updateSynopsis).toHaveBeenCalledTimes(1);
    unmount();
    expect(updateSynopsis).toHaveBeenCalledTimes(1);

    write.resolve();
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(updateSynopsis).toHaveBeenCalledTimes(1);
  });
});

describe("InlineSynopsisEditor — doubleClick trigger", () => {
  it("only enters edit mode on double click", async () => {
    const user = userEvent.setup();
    render(
      <InlineSynopsisEditor
        nodeId="s1"
        synopsis="Text"
        triggerOn="doubleClick"
      />,
    );
    await user.click(screen.getByText("Text"));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await user.dblClick(screen.getByText("Text"));
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });
});

describe("InlineSynopsisEditor — alwaysEditing mode", () => {
  it("renders textarea immediately without click", () => {
    render(<InlineSynopsisEditor nodeId="s1" synopsis="Text" alwaysEditing />);
    expect(screen.getByRole("textbox")).toHaveValue("Text");
  });

  it("Enter key adds newline instead of saving", async () => {
    const user = userEvent.setup();
    render(<InlineSynopsisEditor nodeId="s1" synopsis="Line1" alwaysEditing />);
    const ta = screen.getByRole("textbox");
    await user.click(ta);
    await user.keyboard("{Enter}");
    // textarea still visible
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    // updateSynopsis not called (debounce not fired yet)
    expect(updateSynopsis).not.toHaveBeenCalled();
  });

  it("syncs when synopsis prop changes externally", async () => {
    const { rerender } = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Initial" alwaysEditing />,
    );
    expect(screen.getByRole("textbox")).toHaveValue("Initial");
    rerender(
      <InlineSynopsisEditor
        nodeId="s1"
        synopsis="AI generated"
        alwaysEditing
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("textbox")).toHaveValue("AI generated"),
    );
  });

  it("flushes save on blur without exiting", async () => {
    const user = userEvent.setup();
    render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
    );
    const ta = screen.getByRole("textbox");
    await user.clear(ta);
    await user.type(ta, "Updated");
    await user.tab();
    await waitFor(() =>
      expect(updateSynopsis).toHaveBeenCalledWith("s1", "Updated"),
    );
    // textarea still rendered (alwaysEditing)
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("flushes its pending edit on unmount", async () => {
    const { unmount } = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Updated before unmount" },
    });
    expect(updateSynopsis).not.toHaveBeenCalled();

    unmount();

    await waitFor(() =>
      expect(updateSynopsis).toHaveBeenCalledWith(
        "s1",
        "Updated before unmount",
      ),
    );
    expect(updateSynopsis).toHaveBeenCalledTimes(1);
  });

  it.each(["閉じた", "別の場面に替わった"])(
    "保存できない入力は、欄が%s後は、開いている欄の物として数えない",
    async (how) => {
      updateSynopsis.mockRejectedValue(new Error("disk"));
      const view = render(
        <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
      );
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Typed" },
      });
      const save = () => flushPendingSynopsisSavesForNode("s1");
      await expect(save()).rejects.toThrow("disk");
      expect(hasUnsavedOpenSynopsisForNode("s1")).toBe(true);

      if (how === "閉じた") view.unmount();
      else
        view.rerender(
          <InlineSynopsisEditor nodeId="s2" synopsis="Other" alwaysEditing />,
        );
      await expect(save()).rejects.toThrow("disk");
      expect(hasPendingSynopsisSaveForNode("s1")).toBe(true);
      expect(hasUnsavedOpenSynopsisForNode("s1")).toBe(false);
    },
  );

  it("行が無くて書けなかった入力は、欄を閉じた後も保存待ちとして持つ", async () => {
    updateSynopsis.mockResolvedValue(false);
    const view = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Typed" },
    });
    view.unmount();
    await expect(flushPendingSynopsisSavesForNode("s1")).rejects.toThrow();
    expect(hasPendingSynopsisSaveForNode("s1")).toBe(true);
    expect(collectQuiescenceProviderRecovery()).toContainEqual({
      kind: "inline-synopsis",
      documentKey: "tree-synopsis\u0000s1",
      value: "Typed",
    });
  });

  describe.each(["あらすじ", "狙い"])(
    "%sを打ち、保存が終わる前に別の場面へ替わった時",
    (kind) => {
      const field = () => screen.getByRole<HTMLTextAreaElement>("textbox");
      function typeAndSwitch() {
        const write = deferred<void>();
        const save = vi.fn((_nodeId: string, _text: string) =>
          Promise.resolve(),
        );
        save.mockReturnValueOnce(write.promise);
        updateSynopsis.mockImplementation(save);
        const at = (nodeId: string, text: string) => (
          <InlineSynopsisEditor
            nodeId={nodeId}
            synopsis={text}
            alwaysEditing
            onSave={
              kind === "狙い" ? (value) => save(nodeId, value) : undefined
            }
          />
        );
        const view = render(at("s1", "One"));
        fireEvent.change(field(), { target: { value: "One typed" } });
        view.rerender(at("s2", "Two"));
        return { save, write };
      }

      it("欄には、替わった場面の文を見せる", () => {
        typeAndSwitch();
        expect(field()).toHaveValue("Two");
      });

      it("続けて打った文だけを、替わった場面に保存する", async () => {
        const { save, write } = typeAndSwitch();
        fireEvent.change(field(), {
          target: { value: `${field().value} more` },
        });
        write.resolve();
        await act(async () => {
          await flushPendingSynopsisSavesForNode("s1");
          await flushPendingSynopsisSavesForNode("s2");
        });
        expect(save.mock.calls).toEqual([
          ["s1", "One typed"],
          ["s2", "Two more"],
        ]);
      });
    },
  );

  describe.each(["あらすじ", "狙い"])(
    "閉じた欄で保存できなかった%sがある時",
    (kind) => {
      const save = vi.fn();
      const kept = () => collectQuiescenceProviderRecovery();
      const flush = () => act(() => flushPendingSynopsisSaves());
      const open = (synopsis: string, alwaysEditing = true) =>
        render(
          <InlineSynopsisEditor
            nodeId="s1"
            synopsis={synopsis}
            alwaysEditing={alwaysEditing}
            onSave={kind === "狙い" ? (...args) => save(...args) : undefined}
          />,
        );
      const field = () => screen.getByRole("textbox");
      beforeEach(async () => {
        save.mockReset().mockRejectedValue(new Error("disk"));
        updateSynopsis.mockImplementation((_id, ...args) => save(...args));
        const view = open("Original");
        fireEvent.change(field(), { target: { value: "Typed" } });
        view.unmount();
        await act(async () => {
          await expect(flushPendingSynopsisSaves()).rejects.toThrow("disk");
        });
        save.mockReset().mockResolvedValue(undefined);
      });

      it("次に開いた欄に見せ、何もせずに閉じれば書かずに持つ", async () => {
        const view = open("Original");
        expect(field()).toHaveValue("Typed");
        view.unmount();
        await act(async () => {});
        expect(save).not.toHaveBeenCalled();
        expect(kept()).toHaveLength(1);
      });

      it.each(["Typed more", "", "Original"])(
        "見せた欄を %j に打ち替えて保存すれば、持たない",
        async (value) => {
          open("Original");
          fireEvent.change(field(), { target: { value } });
          await flush();
          expect(save.mock.calls).toEqual([[value]]);
          expect(kept()).toEqual([]);
        },
      );

      it.each([true, false])(
        "見せた欄に入って出れば保存する（いつも開いている欄 %s）",
        async (alwaysEditing) => {
          open("Original", alwaysEditing);
          if (!alwaysEditing) fireEvent.click(screen.getByText("Original"));
          expect(field()).toHaveValue("Typed");
          await act(async () => fireEvent.blur(field()));
          expect(save.mock.calls).toEqual([
            ["Typed", { expected: "Original" }],
          ]);
          expect(kept()).toEqual([]);
        },
      );

      it.each(["打ってすぐ", "保存に失敗した後"])(
        "見せた文を変え、%sに Escape を押しても、次に開いた欄に見せる",
        async (when) => {
          open("Original", false);
          fireEvent.click(screen.getByText("Original"));
          fireEvent.change(field(), { target: { value: "Typed more" } });
          if (when === "保存に失敗した後") {
            save.mockRejectedValueOnce(new Error("disk"));
            await act(async () => fireEvent.blur(field()));
          }
          fireEvent.keyDown(field(), { key: "Escape" });
          expect(kept()).toMatchObject([{ value: "Typed" }]);
          fireEvent.click(screen.getByText("Original"));
          expect(field()).toHaveValue("Typed");
        },
      );

      it("項目がほかで変わっていれば、開いて何もせずに出た欄を閉じる", async () => {
        save.mockRejectedValue(new Error("disk"));
        open("Changed", false);
        fireEvent.click(screen.getByText("Changed"));
        await act(async () => fireEvent.blur(field()));
        expect(screen.queryByRole("textbox")).toBeNull();
        expect(kept()).toMatchObject([{ value: "Typed" }]);
      });

      it("項目がほかで変わっていれば、今の値を見せ、書かずに持つ", async () => {
        save.mockRejectedValue(new Error("version conflict"));
        open("Changed");
        expect(field()).toHaveValue("Changed");
        await act(async () => fireEvent.blur(field()));
        expect(field()).toHaveValue("Changed");
        expect(save.mock.calls).toEqual([["Typed", { expected: "Original" }]]);
        expect(kept()).toHaveLength(1);
      });
    },
  );

  it.each(["途中", "失敗した後"])(
    "保存の%sに別の欄で打つと、書けなかった入力を、元の欄を出た後も持つ",
    async (when) => {
      const write = deferred<void>();
      const failing = write.promise.then(() => {
        throw new Error("disk");
      });
      failing.catch(() => {});
      updateSynopsis.mockReturnValueOnce(failing);
      render(
        <>
          <InlineSynopsisEditor nodeId="s1" synopsis="Original" />
          <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />
        </>,
      );
      const openFirst = () =>
        fireEvent.click(screen.getByText("Original", { ignore: "textarea" }));
      openFirst();
      const [first, second] = screen.getAllByRole("textbox");
      fireEvent.change(first, { target: { value: "First" } });
      await act(async () => fireEvent.blur(first));
      if (when === "失敗した後") await act(async () => write.resolve());
      fireEvent.change(second, { target: { value: "Second" } });
      await act(async () => write.resolve());
      await act(async () => {
        await flushPendingSynopsisSavesForNode("s1");
      });
      if (when === "失敗した後")
        await act(async () => fireEvent.keyDown(first, { key: "Enter" }));
      expect(screen.getAllByRole("textbox")).toHaveLength(1);
      expect(updateSynopsis.mock.calls).toEqual([
        ["s1", "First"],
        ["s1", "Second"],
      ]);
      expect(collectQuiescenceProviderRecovery()).toMatchObject([
        { value: "First" },
      ]);
      // 開き直して、何も打たずに取り消しても持ち続ける。
      openFirst();
      fireEvent.keyDown(screen.getAllByRole("textbox")[0], { key: "Escape" });
      expect(collectQuiescenceProviderRecovery()).toMatchObject([
        { value: "First" },
      ]);
    },
  );

  it.each(["Original", ""])(
    "閉じた後の再試行は、欄を開いた時の値 %j と比べる",
    async (opened) => {
      updateSynopsis.mockRejectedValueOnce(new Error("disk"));
      const at = (synopsis: string) => (
        <InlineSynopsisEditor nodeId="s1" synopsis={synopsis} />
      );
      const view = render(at(opened));
      fireEvent.click(screen.getByText(opened || "No synopsis"));
      view.rerender(at("Changed"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "Typed" },
      });
      await act(async () => fireEvent.blur(screen.getByRole("textbox")));
      view.unmount();
      await act(async () => {});
      expect(updateSynopsis.mock.calls).toEqual([
        ["s1", "Typed"],
        ["s1", "Typed", { expected: opened }],
      ]);
    },
  );

  it("保存の途中の入力を見せた欄に入って出た後も、後から変わった値を見せる", async () => {
    const write = deferred<void>();
    updateSynopsis.mockReturnValueOnce(write.promise);
    const at = (synopsis: string) => (
      <InlineSynopsisEditor nodeId="s1" synopsis={synopsis} alwaysEditing />
    );
    const first = render(at("Original"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Typed" },
    });
    first.unmount();
    const next = render(at("Original"));
    expect(screen.getByRole("textbox")).toHaveValue("Typed");
    fireEvent.blur(screen.getByRole("textbox"));
    await act(async () => write.resolve());
    next.rerender(at("Typed"));
    next.rerender(at("Changed"));
    expect(screen.getByRole("textbox")).toHaveValue("Changed");
    expect(updateSynopsis.mock.calls).toEqual([["s1", "Typed"]]);
  });

  it("前の場面の保存の終わりは、替わった場面で打った入力を取り消さない", async () => {
    const write = deferred<void>();
    updateSynopsis.mockReturnValueOnce(write.promise);
    const at = (nodeId: string, text: string) => (
      <InlineSynopsisEditor nodeId={nodeId} synopsis={text} />
    );
    const type = (from: string, value: string) => {
      fireEvent.click(screen.getByText(from));
      const field = screen.getByRole("textbox");
      fireEvent.change(field, { target: { value } });
      return field;
    };
    const view = render(at("s1", "One"));
    fireEvent.blur(type("One", "One typed"));
    view.rerender(at("s2", "Two"));
    const next = type("Two", "Two typed");
    await act(async () => write.resolve());
    expect(next).toHaveValue("Two typed");
    await act(() => flushPendingSynopsisSavesForNode("s2"));
    expect(updateSynopsis.mock.calls).toEqual([
      ["s1", "One typed"],
      ["s2", "Two typed"],
    ]);
  });

  it("欄を閉じた後に保存に失敗した時も、1 回だけ知らせる", async () => {
    updateSynopsis.mockRejectedValue(new Error("disk"));
    const view = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
    );
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Typed" },
    });
    view.unmount();
    const save = () => flushPendingSynopsisSavesForNode("s1");
    await expect(save()).rejects.toThrow("disk");
    await expect(save()).rejects.toThrow("disk");
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      ["Synopsis の保存に失敗しました"],
    ]);
    expect(updateSynopsis.mock.calls.at(-1)).toEqual([
      "s1",
      "Typed",
      { expected: "Original" },
    ]);
  });

  it("別の場面に替わって同じ場面に来ても、前の入力を開いている欄の物として数えない", async () => {
    updateSynopsis.mockRejectedValue(new Error("disk"));
    const at = (nodeId: string) => (
      <InlineSynopsisEditor nodeId={nodeId} synopsis="Original" alwaysEditing />
    );
    const view = render(at("s1"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Typed" },
    });
    view.rerender(at("s2"));
    view.rerender(at("s1"));
    await expect(flushPendingSynopsisSavesForNode("s1")).rejects.toThrow(
      "disk",
    );
    expect(hasPendingSynopsisSaveForNode("s1")).toBe(true);
    expect(hasUnsavedOpenSynopsisForNode("s1")).toBe(false);
  });

  it("keeps a newer local edit when an older save updates the prop", async () => {
    const firstWrite = deferred<void>();
    updateSynopsis
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValueOnce(undefined);
    const { rerender } = render(
      <InlineSynopsisEditor nodeId="s1" synopsis="Original" alwaysEditing />,
    );
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "First value" } });
    fireEvent.blur(textarea);
    expect(updateSynopsis).toHaveBeenCalledWith("s1", "First value");

    fireEvent.change(textarea, { target: { value: "Latest value" } });
    rerender(
      <InlineSynopsisEditor nodeId="s1" synopsis="First value" alwaysEditing />,
    );
    expect(screen.getByRole("textbox")).toHaveValue("Latest value");

    const flush = flushQuiescenceProviderStage("scoped-mutations");
    firstWrite.resolve();
    await flush;

    expect(updateSynopsis.mock.calls).toEqual([
      ["s1", "First value"],
      ["s1", "Latest value"],
    ]);
  });
});
