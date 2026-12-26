import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState, type CSSProperties } from "react";
import type { Editor } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { resolveEditorTheme } from "@/features/timelapse/resolveEditorTheme";
import { SummaryField } from "./SummaryField";
import {
  isEditableSummaryDraft,
  summaryDraftFromStored,
  summaryDraftFromPlain,
} from "./summaryDraft";
import {
  focusSummaryEnd,
  summaryMarks,
  summaryText,
} from "./summaryField.testSupport";

const props = {
  testId: "codex-detail-summary",
  rows: 3,
  placeholder: "Short description...",
  ariaLabel: "概要",
  readOnly: false,
  onReadState: vi.fn(),
  onChange: vi.fn(),
};
const ai = {
  source: "ai",
  timestamp: "12:00",
  model: "123",
  chatMessageId: "message",
  traceId: "trace",
  toolName: "tool",
  toolVersion: "1.0",
  manualOverride: false,
  originalLength: 42,
};
const manual = { ...ai, manualOverride: true };
const unknown = { ...ai, source: "unknown" };
const run = (text: string, attrs?: object) => ({
  type: "text",
  text,
  ...(attrs && { marks: [{ type: "authorship", attrs }] }),
});
const para = (...content: object[]) => ({ type: "paragraph", content });
const doc = (...content: object[]) =>
  summaryDraftFromStored(JSON.stringify({ type: "doc", content }));
const line = (...runs: object[]) => doc(para(...runs));
const span = (from: number, to: number, attrs: object) => ({ from, to, attrs });
const field = () => screen.getByTestId(props.testId);
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
function Controlled({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <SummaryField
      {...props}
      value={value}
      onChange={(draft) => {
        props.onChange(draft);
        setValue(draft);
      }}
    />
  );
}
function open(initial: string) {
  return render(<Controlled initial={initial} />);
}
async function select(from: number, to = from) {
  act(() => {
    editor().commands.setTextSelection({ from: from + 1, to: to + 1 });
    editor().view.focus();
  });
  await frame();
}
const key = (k: string) => userEvent.keyboard(`{Control>}${k}{/Control}`);
type Send = (method: string, params: object) => Promise<unknown>;
const send: Send = (method, params) =>
  (cdp() as unknown as { send: Send }).send(method, params);
const compose = (text: string) =>
  send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
const commit = (text: string) => send("Input.insertText", { text });
afterEach(() => {
  cleanup();
  for (const [draft] of props.onChange.mock.calls)
    expect(isEditableSummaryDraft(draft)).toBe(true);
  vi.clearAllMocks();
  useAttributionStore.setState({ showAttribution: false, filterSource: null });
});

it.each(
  [
    undefined,
    ai,
    unknown,
    manual,
    { ...unknown, manualOverride: true },
  ].flatMap((attrs) => [false, true].map((ime) => ({ attrs, ime }))),
)("入力した文字だけが無印になる（%#）", async ({ attrs, ime }) => {
  open(line(run("甲乙", attrs)));
  await select(1);
  if (ime) {
    await compose("あ");
    await frame();
    expect(editor().view.composing).toBe(true);
    expect(props.onChange).toHaveBeenLastCalledWith(
      line(run("甲", attrs), run("あ"), run("乙", attrs)),
    );
    await commit("字");
  } else await userEvent.keyboard("字");
  await frame();
  expect(summaryText(field())).toBe("甲字乙");
  expect(summaryMarks(field())).toEqual(
    attrs ? [span(0, 1, attrs), span(2, 3, attrs)] : [],
  );
  expect(props.onChange).toHaveBeenLastCalledWith(
    line(run("甲", attrs), run("字"), run("乙", attrs)),
  );
});

it.each([
  { prefix: "", attrs: ai },
  { prefix: "前", attrs: { ...unknown, manualOverride: true } },
])(
  "Backspace の直後に打った一字は無印になる（%#）",
  async ({ prefix, attrs }) => {
    const human = { ...ai, source: "human" };
    const before = prefix ? [run(prefix, human)] : [];
    open(line(...before, run("甲", attrs)));
    await select(prefix.length + 1);
    await userEvent.keyboard("{Backspace}");
    expect(summaryText(field())).toBe(prefix);
    await userEvent.keyboard("x");
    await frame();
    expect(summaryText(field())).toBe(prefix + "x");
    expect(summaryMarks(field())).toEqual(prefix ? [span(0, 1, human)] : []);
    expect(props.onChange).toHaveBeenLastCalledWith(line(...before, run("x")));
  },
);

function data(plain: string) {
  const transfer = new DataTransfer();
  transfer.setData(
    "text/html",
    '<span data-authorship="ai" source="ai" model="foreign">外来</span>',
  );
  if (plain) transfer.setData("text/plain", plain);
  return transfer;
}
function paste(text: string) {
  fireEvent(
    field(),
    new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data(text),
    }),
  );
}
it.each(["\r\n字\r\n\r末\n", "字", ""])(
  "貼り付けは平文と空行だけを入れる（%#）",
  async (text) => {
    open(line(run("甲乙", { ...ai, source: "human" })));
    await select(1);
    paste(text);
    const inserted = text.replace(/\r\n?/g, "\n");
    expect(summaryText(field())).toBe(`甲${inserted}乙`);
    const human = { ...ai, source: "human" };
    expect(summaryMarks(field())).toEqual(
      inserted
        ? [
            span(0, 1, human),
            span(inserted.length + 1, inserted.length + 2, human),
          ]
        : [span(0, 2, human)],
    );
  },
);
it("変換中の貼付けは受けない", async () => {
  open("");
  await select(0);
  await compose("あ");
  await frame();
  paste("外来");
  await commit("あ");
  await frame();
  expect(summaryText(field())).toBe("あ");
});

const three = doc(
  para(run("甲乙", ai)),
  para(run("丙丁", manual)),
  para(run("戊己", ai)),
);
function transferFields() {
  return render(
    <>
      <div data-testid="source">
        <strong>前</strong>
        <Controlled initial={three} />
        <span>後</span>
      </div>
      <div contentEditable data-testid="sink" />
      <span>末</span>
    </>,
  );
}
async function readPaste() {
  const sink = screen.getByTestId("sink");
  const formats: Record<string, string> = {};
  sink.addEventListener(
    "paste",
    (e) => {
      e.preventDefault();
      for (const type of e.clipboardData!.types)
        formats[type] = e.clipboardData!.getData(type);
    },
    { once: true },
  );
  sink.focus();
  await key("v");
  return formats;
}
function outsideSelection() {
  const source = screen.getByTestId("source");
  const range = document.createRange();
  range.setStart(source.firstChild!.firstChild!, 0);
  range.setEnd(source.lastChild!.firstChild!, 1);
  const sel = getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return sel.toString();
}
function drag(
  target: HTMLElement,
  x: number,
  y: number,
  transfer = new DataTransfer(),
  type = "dragstart",
  copy = false,
) {
  fireEvent(
    target,
    new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      dataTransfer: transfer,
      ctrlKey: copy,
    }),
  );
  return transfer;
}
function point(pos: number) {
  const { left, top, bottom } = editor().view.coordsAtPos(pos + 1);
  return [left, (top + bottom) / 2] as const;
}
it.each(["c", "x"])("三段落をまたぐ選択を平文で渡す（%s）", async (op) => {
  transferFields();
  await select(1, 9);
  await key(op);
  expect(await readPaste()).toEqual({ "text/plain": "乙\n丙丁\n戊" });
  if (op === "x") {
    expect(summaryText(field())).toBe("甲己");
    expect(summaryMarks(field())).toEqual([span(0, 2, ai)]);
  }
});
it("外からまたがるコピーと全選択は平文だけを渡し、外からの切り取りは何も変えない", async () => {
  transferFields();
  const selected = outsideSelection();
  expect(selected).toBe("前\n甲乙\n丙丁\n戊己\n後");
  await key("c");
  expect(await readPaste()).toEqual({ "text/plain": selected });
  screen.getByTestId("sink").blur();
  outsideSelection();
  await key("x");
  expect(await readPaste()).toEqual({ "text/plain": selected });
  expect(summaryText(field())).toBe("甲乙\n丙丁\n戊己");
  const source = screen.getByTestId("source");
  source.tabIndex = 0;
  source.focus();
  getSelection()!.removeAllRanges();
  await key("a");
  const all = getSelection()!.toString();
  expect(all).toContain("甲乙\n丙丁\n戊己");
  await key("c");
  expect(await readPaste()).toEqual({ "text/plain": all });
});
it("欄を含まない選択だけ太字を保つ", async () => {
  transferFields();
  getSelection()!.selectAllChildren(
    screen.getByTestId("source").querySelector("strong")!,
  );
  await key("c");
  expect((await readPaste())["text/html"]).toContain("<strong");
  screen.getByTestId("sink").blur();
  const selected = outsideSelection();
  await key("c");
  expect(await readPaste()).toEqual({ "text/plain": selected });
});
it("欄の外から選択をドラッグすると宛先には平文だけが届く", async () => {
  transferFields();
  const label = screen.getByTestId("source").querySelector("strong")!;
  const sink = screen.getByTestId("sink");
  sink.style.height = "40px";
  const selected = outsideSelection();
  expect(selected).toBe("前\n甲乙\n丙丁\n戊己\n後");
  const received: Record<string, string> = {};
  sink.addEventListener("dragover", (event) => event.preventDefault());
  sink.addEventListener("drop", (event) => {
    event.preventDefault();
    for (const type of event.dataTransfer!.types)
      received[type] = event.dataTransfer!.getData(type);
  });
  await userEvent.dragAndDrop(label, sink);
  expect(received).toEqual({ "text/plain": selected });
});

it.each([false, true])(
  "欄の文字を含むドラッグの宛先には平文だけを渡す（外から %s）",
  async (outside) => {
    transferFields();
    await select(0, 10);
    const target = outside ? screen.getByTestId("source") : field();
    const plain = outside ? outsideSelection() : "甲乙\n丙丁\n戊己";
    const transfer = outside ? data(plain) : new DataTransfer();
    drag(target, ...point(1), transfer);
    const sink = screen.getByTestId("sink");
    let received: Record<string, string> = {};
    sink.addEventListener("drop", (e) => {
      e.preventDefault();
      received = Object.fromEntries(
        e.dataTransfer!.types.map((type) => [
          type,
          e.dataTransfer!.getData(type),
        ]),
      );
    });
    drag(sink, 0, 0, transfer, "drop");
    expect(received).toEqual({ "text/plain": plain });
  },
);

it.each(
  [ai, unknown].flatMap((attrs) =>
    [false, true].flatMap((copy) =>
      [0, 2, 3].map((pos) => ({ attrs, copy, pos })),
    ),
  ),
)("欄の中の移動・複製は出典を保つ（%#）", async ({ attrs, copy, pos }) => {
  open(line(run("前"), run("甲乙", attrs), run("後"), run("丙丁", manual)));
  await select(4, 6);
  const transfer = drag(field(), ...point(5));
  expect(editor().view.dragging).not.toBeNull();
  drag(field(), ...point(pos), transfer, "drop", copy);
  const original = "前甲乙後";
  expect(summaryText(field())).toBe(
    original.slice(0, pos) +
      "丙丁" +
      original.slice(pos) +
      (copy ? "丙丁" : ""),
  );
  const spans =
    pos === 0
      ? [span(0, 2, manual), span(3, 5, attrs)]
      : pos === 2
        ? [span(1, 2, attrs), span(2, 4, manual), span(4, 5, attrs)]
        : [span(1, 3, attrs), span(3, 5, manual)];
  if (copy) spans.push(span(6, 8, manual));
  expect(summaryMarks(field())).toEqual(spans);
});
it("外から落とした文字は無印で入り、位置のない drop は受けない", async () => {
  open(line(run("甲乙", ai)));
  await select(0);
  drag(field(), ...point(1), data("字"), "drop");
  drag(field(), -100, -100, data("外"), "drop");
  expect(summaryText(field())).toBe("甲字乙");
  expect(summaryMarks(field())).toEqual([span(0, 1, ai), span(2, 3, ai)]);
});
it.each(["c", "x"])("同じ欄に貼り付けた文字は無印になる（%s）", async (op) => {
  open(line(run("甲乙", manual)));
  await select(0, 1);
  await key(op);
  focusSummaryEnd(field());
  await frame();
  await key("v");
  expect(summaryText(field())).toBe(op === "x" ? "乙甲" : "甲乙甲");
  expect(summaryMarks(field())).toEqual([span(0, op === "x" ? 1 : 2, manual)]);
});
it("履歴のない時と外からの反映後は元の文に戻らない", async () => {
  const first = line(run("甲乙", ai));
  const view = render(
    <>
      <textarea data-testid="other" />
      <SummaryField {...props} value={first} />
    </>,
  );
  const other = screen.getByTestId("other") as HTMLTextAreaElement;
  await userEvent.type(other, "abc");
  await select(1);
  await key("z");
  await key("{Shift>}z{/Shift}");
  expect(other.value).toBe("abc");
  await userEvent.keyboard("X");
  await key("z");
  expect(summaryMarks(field())).toEqual([span(0, 2, ai)]);
  await key("y");
  expect(summaryText(field())).toBe("甲X乙");
  expect(summaryMarks(field())).toEqual([span(0, 1, ai), span(2, 3, ai)]);
  view.rerender(
    <>
      <textarea data-testid="other" />
      <SummaryField {...props} value={summaryDraftFromPlain("更新")} />
    </>,
  );
  await key("z");
  expect(summaryText(field())).toBe("更新");
});
it("二つの印をまたぐ入力の後も文字列属性を保つ", async () => {
  open(line(run("甲乙", manual), run("丙丁", unknown)));
  await select(1, 3);
  await userEvent.keyboard("X");
  expect(summaryText(field())).toBe("甲X丁");
  expect(summaryMarks(field())).toEqual([
    span(0, 1, manual),
    span(2, 3, unknown),
  ]);
});

it.each(["", "甲", "甲\n乙\n丙\n丁\n戊", "字".repeat(200)])(
  "三行の欄と同じ寸法・文字・枠で表示する（%#）",
  async (value) => {
    const view = render(
      <div
        style={
          {
            width: 240,
            "--editor-paragraph-indent": "1em",
            "--editor-paragraph-spacing": "12px",
          } as CSSProperties
        }
      >
        <div>
          <textarea
            rows={3}
            defaultValue={value}
            placeholder={props.placeholder}
            className="w-full resize-none rounded-md border border-input bg-background px-2 py-1.5 text-sm read-only:opacity-60"
          />
        </div>
        <div>
          <Controlled initial={summaryDraftFromPlain(value)} />
        </div>
      </div>,
    );
    const original = view.container.querySelector("textarea")!;
    const style = getComputedStyle(original);
    const actual = getComputedStyle(field());
    for (const key of [
      "height",
      "width",
      "margin",
      "padding",
      "fontSize",
      "fontFamily",
      "lineHeight",
      "border",
      "backgroundColor",
      "color",
      "borderRadius",
    ] as const)
      expect.soft(actual[key], key).toBe(style[key]);
    expect(field().querySelector("[data-summary-paragraph]")).toHaveStyle({
      textIndent: "0px",
      margin: "0px",
    });
    // 欄そのものの枠の高さで比べる（入れ物の高さは baseline の隙間を含むので比べない）。
    expect(field().getBoundingClientRect().height).toBe(
      original.getBoundingClientRect().height,
    );
    if (!value)
      expect(
        getComputedStyle(
          screen.getByText(props.placeholder, { selector: "span" }),
        ).color,
      ).toBe(getComputedStyle(original, "::placeholder").color);
    if (value.length > 3)
      expect(field().scrollHeight).toBeGreaterThan(field().clientHeight);
    original.focus();
    const outline = style.outline;
    field().focus();
    expect(actual.outline).toBe(outline);
  },
);
it("色と手動指定の枠は表示設定・絞り込みに従う", () => {
  open(line(run("甲", manual), run("乙", unknown)));
  const outline = () =>
    getComputedStyle(field().querySelector("[data-summary-manual]")!)
      .outlineStyle;
  expect(outline()).toBe("none");
  expect(field().querySelector(".attribution-ai")).toBeNull();
  act(() => useAttributionStore.setState({ showAttribution: true }));
  expect(field().querySelector(".attribution-ai")?.textContent).toBe("甲");
  expect(field().querySelector(".attribution-unknown")?.textContent).toBe("乙");
  expect(outline()).toBe("dashed");
  act(() => useAttributionStore.setState({ filterSource: "ai" }));
  expect(outline()).toBe("none");
  expect(props.onChange).not.toHaveBeenCalled();
});
it.each(["{Enter}", "{Shift>}{Enter}{/Shift}", "{Control>}{Enter}{/Control}"])(
  "改行は一つの LF として表示し、前の出典を持ち越さない（%s）",
  async (key) => {
    open(line(run("甲乙", ai)));
    await select(1);
    await userEvent.keyboard(key + "X");
    expect(summaryText(field())).toBe("甲\nX乙");
    expect(summaryMarks(field())).toEqual([span(0, 1, ai), span(3, 4, ai)]);
  },
);

it("続けて入力した文字のすべてを渡す", async () => {
  open("");
  focusSummaryEnd(field());
  await frame();
  const text = "abcdefghijklmnopqrst";
  await userEvent.keyboard(text);
  expect(summaryText(field())).toBe(text);
  expect(props.onChange).toHaveBeenLastCalledWith(summaryDraftFromPlain(text));
});
it.each([true, false])(
  "読み取り専用への切替前に欄に焦点がある時だけ焦点を移す（%s）",
  async (focus) => {
    const element = (readOnly: boolean) => (
      <>
        <button>別</button>
        <SummaryField {...props} value="" readOnly={readOnly} />
      </>
    );
    const view = render(element(false));
    const other = screen.getByText("別");
    (focus ? field() : other).focus();
    for (const readOnly of [true, false]) {
      if (focus) {
        fireEvent.blur(field());
        fireEvent.focusOut(field());
      }
      view.rerender(element(readOnly));
      await frame();
      expect(document.activeElement).toBe(focus ? field() : other);
    }
  },
);
it("原稿の書体を概要欄から取らない", () => {
  render(
    <>
      <Controlled initial="" />
      <div
        className="tiptap"
        style={{ fontFamily: "Georgia", fontSize: 23, lineHeight: "37px" }}
      />
    </>,
  );
  expect(resolveEditorTheme()).toMatchObject({
    fontFamily: "Georgia",
    fontSizePx: 23,
    lineHeightPx: 37,
  });
});
