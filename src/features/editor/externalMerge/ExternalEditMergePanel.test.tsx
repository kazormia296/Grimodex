// @vitest-environment happy-dom
import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import {
  ExternalEditMergePanel,
  type MergeChoices,
  type MergeRow,
} from "./ExternalEditMergePanel";

const paragraph = (text: string) => ({ type: "paragraph" as const, text });
const body: MergeRow = {
  id: "a",
  section: "body",
  kind: "both",
  mine: paragraph("左"),
  saved: paragraph("右"),
};
const beat: MergeRow = {
  id: "b",
  section: "beats",
  kind: "both",
  mine: { type: "beat", text: "指示", pov: "甲" },
  saved: { type: "beat", text: "指示", pov: "乙" },
};

function show(rows: MergeRow[]) {
  const onApply = vi.fn();
  const onCancel = vi.fn();
  function Panel() {
    const [choices, setChoices] = useState<MergeChoices>({});
    return (
      <ExternalEditMergePanel
        rows={rows}
        choices={choices}
        onChange={setChoices}
        onApply={onApply}
        onCancel={onCancel}
      />
    );
  }
  render(<Panel />);
  return { onApply, onCancel };
}

function row(name: RegExp) {
  return within(screen.getByRole("group", { name }));
}

it("両方の変更は本文、未配置の順で両方残し、片側だけの未配置と一致行は出さない", () => {
  show([beat, body, { ...beat, kind: "mineOnly" }, { ...body, kind: "same" }]);
  expect(screen.getByText("両方で変わった所")).toBeInTheDocument();
  expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual([
    "保存されている内容と違いがあります",
    "本文",
    "未配置ビート",
  ]);
  const groups = screen.getAllByRole("group", { name: /この画面/ });
  expect(groups).toHaveLength(2);
  expect(groups[0]).toHaveTextContent(/この画面.*左.*保存されている内容.*右/);
  expect(groups[1]).toHaveTextContent(/甲.*乙/);
  expect(screen.getByText("種類・視点が違います")).toBeInTheDocument();
  for (const group of groups) {
    expect(within(group).getByLabelText("両方残す")).toBeChecked();
  }
  expect(screen.queryByText(ja.externalWrite.merge.undoNote)).toBeNull();
  expect(screen.queryByText(ja.externalWrite.merge.markOnly)).toBeNull();
});

it("削除なら残る側、本文のビート・生成された文ならこの画面を二択の既定にする", () => {
  show([
    { ...body, mine: "deleted" },
    { ...beat, saved: "deleted" },
    { ...body, id: "c", mine: { type: "beat", text: "本文内" } },
    { ...body, id: "d", saved: { type: "generated", text: "生成分" } },
  ]);
  expect(screen.queryByLabelText("両方残す")).toBeNull();
  expect(screen.getAllByRole("radio")).toHaveLength(8);
  expect(
    row(/削除.*右/).getByRole("radio", { checked: true }),
  ).toHaveAccessibleName("保存されている内容");
  for (const name of [/指示/, /本文内/, /生成分/]) {
    expect(row(name).getByLabelText("この画面の内容")).toBeChecked();
  }
});

it("片側の変更はそれぞれの件数と既定を示し、この画面の変更だけ閉じて始める", () => {
  show([
    { ...body, kind: "mineOnly", mine: paragraph("編集中") },
    { ...body, kind: "savedOnly", id: "s" },
    { ...body, kind: "savedOnly", id: "t", mine: "none" },
  ]);
  expect(
    screen.getByText("保存されている側で変わった所（2）").closest("details"),
  ).toHaveAttribute("open");
  const mine = screen.getByText("この画面で変えた所（1）");
  expect(mine.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(mine);
  expect(row(/編集中/).getByLabelText("この画面の内容")).toBeChecked();
  expect(row(/なし/).getByLabelText("保存されている内容")).toBeChecked();
  expect(screen.queryByLabelText("両方残す")).toBeNull();
});

it("基点不明では片側にしかない行も含めてすべてこの画面を選ぶ", () => {
  show([
    { ...body, unknownBase: true },
    { ...beat, unknownBase: true, mine: "none" },
  ]);
  expect(screen.getByText("両方で変わった所")).toBeInTheDocument();
  expect(screen.getAllByLabelText("この画面の内容")).toHaveLength(2);
  for (const input of screen.getAllByLabelText("この画面の内容")) {
    expect(input).toBeChecked();
  }
});

it("選んだ行だけ変え、保存時に未操作の行も含めた結果を渡す", () => {
  const { onApply } = show([
    body,
    beat,
    { ...body, id: "c", kind: "mineOnly" },
    { ...body, id: "d", kind: "savedOnly" },
  ]);
  fireEvent.click(row(/指示/).getByLabelText("保存されている内容"));
  expect(row(/指示/).getByLabelText("保存されている内容")).toBeChecked();
  expect(
    screen.getByLabelText("両方残す", { selector: ":checked" }),
  ).toBeChecked();
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "この内容で保存" }));
  expect(onApply).toHaveBeenCalledWith({
    a: "keepBoth",
    b: "useSaved",
    c: "useMine",
    d: "useSaved",
  });
});

it("やめるでは保存せず、引数なしで閉じる", () => {
  const { onApply, onCancel } = show([body]);
  fireEvent.click(screen.getByRole("button", { name: "やめる" }));
  expect(onCancel).toHaveBeenCalledWith();
  expect(onApply).not.toHaveBeenCalled();
});

it("保持画面の ja と en のキーと文が承認済みの表と一致する", () => {
  const copy = {
    title: [
      "保存されている内容と違いがあります",
      "This differs from the saved version",
    ],
    description: [
      "残す内容を確かめてください。選ばれている内容のまま保存することもできます。",
      "Check what to keep. You can also save with the current selections.",
    ],
    body: ["本文", "Text"],
    beats: ["未配置ビート", "Unplaced beats"],
    groupBoth: ["両方で変わった所", "Changed in both places"],
    groupSaved: [
      "保存されている側で変わった所（{{count}}）",
      "Changed in the saved version ({{count}})",
    ],
    groupMine: [
      "この画面で変えた所（{{count}}）",
      "Changed on this screen ({{count}})",
    ],
    thisScreen: ["この画面", "This screen"],
    saved: ["保存されている内容", "Saved version"],
    none: ["なし", "None"],
    deleted: ["削除", "Deleted"],
    placed: ["本文に配置", "Placed in text"],
    paragraph: ["段落", "Paragraph"],
    heading: ["見出し", "Heading"],
    beat: ["ビート", "Beat"],
    generated: ["生成された文", "Generated text"],
    metaOnly: ["種類・視点が違います", "Type or viewpoint differs"],
    markOnly: [
      "文字は同じで、書式や印が違います",
      "Same words, different formatting or marks",
    ],
    useMine: ["この画面の内容", "Keep this screen's"],
    useSaved: ["保存されている内容", "Keep the saved one"],
    keepBoth: ["両方残す", "Keep both"],
    undoNote: [
      "合わせて保存すると、元に戻すではそれより前に戻れません。",
      "After saving the combined result, Undo can't go back past this point.",
    ],
    apply: ["この内容で保存", "Save"],
    cancel: ["やめる", "Cancel"],
  };
  [ja, en].forEach((locale, i) => {
    expect(locale.externalWrite.merge).toEqual(
      Object.fromEntries(
        Object.entries(copy).map(([key, pair]) => [key, pair[i]]),
      ),
    );
  });
});
