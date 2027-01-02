// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { generateExport } from "./exportEngine";
import { DEFAULT_EXPORT_SETTINGS, type ExportFormat } from "./types";

const scene: TreeNodeData = {
  id: "s",
  projectId: "p",
  nodeType: "scene",
  parentId: null,
  title: "First",
  sortOrder: "a0",
  synopsis: null,
  intent: null,
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

function exportScene(body: string, format: ExportFormat) {
  return generateExport({
    nodes: [scene],
    contentMap: { s: body },
    checkedIds: new Set(["s"]),
    settings: { ...DEFAULT_EXPORT_SETTINGS, format },
  });
}

it.each(["html", "plaintext"] as const)(
  "Markdown取り込み→%s: 表内の文字も残る",
  (format) => {
    const body = JSON.stringify(
      markdownToPmJson(
        "A\n\n| Key | Value |\n| --- | --- |\n| 01 | CELL-ONLY |\n\nZ",
      ),
    );
    expect(body).toContain('"type":"table"');
    expect(exportScene(body, "markdown")).toContain("CELL-ONLY");
    const output = exportScene(body, format);
    if (format === "plaintext") {
      expect(output).toBe("A\n\nKey\tValue\n01\tCELL-ONLY\n\nZ\n");
    } else {
      const doc = new DOMParser().parseFromString(output, "text/html");
      expect(doc.body.textContent).toMatch(/A.*CELL-ONLY.*Z/s);
      const cells = (selector: string) =>
        Array.from(doc.querySelectorAll(selector), (cell) => cell.textContent);
      expect(cells("table tr th")).toEqual(["Key", "Value"]);
      expect(cells("table tr td")).toEqual(["01", "CELL-ONLY"]);
    }
  },
);

it("表内の装飾を省く場合も本文を残し、HTML では文字をエスケープする", () => {
  const body = JSON.stringify(
    markdownToPmJson("| A | B |\n| --- | --- |\n| | **&lt;tag&gt; &amp;** |"),
  );
  expect(exportScene(body, "plaintext")).toBe("A\tB\n\t<tag> &\n");
  expect(exportScene(body, "html")).toContain(
    "<strong>&lt;tag&gt; &amp;</strong>",
  );
});
