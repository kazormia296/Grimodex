// @vitest-environment happy-dom
// 下見は、描画できない場面があっても、ほかの場面の本文を出す。
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { ExportSettingsPanel } from "./ExportSettingsPanel";
import { DEFAULT_EXPORT_SETTINGS } from "./types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./ExportPresetPicker", () => ({ ExportPresetPicker: () => null }));
vi.mock("@/features/codex/mentionNameResolver", () => ({
  currentCodexMentionResolver: () => undefined,
}));

const body = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

describe("ExportSettingsPanel — 下見", () => {
  it("1 場面が描画できなくても、ほかの場面の本文を出す", async () => {
    const nodes = ["a0", "a1", "a2"].map((sortOrder, i) =>
      makeNodeData({
        id: `s${i + 1}`,
        nodeType: "scene",
        title: `場面${i + 1}`,
        sortOrder,
      }),
    );
    render(
      <ExportSettingsPanel
        settings={DEFAULT_EXPORT_SETTINGS}
        onChange={vi.fn()}
        nodes={nodes}
        contentMap={{
          s1: body("前の本文"),
          s2: '{"type":"doc","content":[null]}',
          s3: body("後の本文"),
        }}
        checkedIds={new Set(["s1", "s2", "s3"])}
        userPresets={[]}
        onUserPresetsChange={vi.fn()}
      />,
    );
    const preview = await screen.findByText(/後の本文/);
    expect(preview).toHaveTextContent("前の本文");
  });
});
