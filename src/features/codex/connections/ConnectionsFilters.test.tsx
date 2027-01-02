// @vitest-environment happy-dom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConnectionsFilters } from "./ConnectionsFilters";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const base = {
  labels: ["友人", "師弟"],
  result: { kind: "list" as const, paths: [] },
  value: {},
  onChange: vi.fn(),
};

const group = (name: string) =>
  within(screen.getByRole("group", { name: `codex.connections.${name}` }));

describe("ConnectionsFilters", () => {
  it("selects and deselects a value on repeated presses", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ConnectionsFilters {...base} onChange={onChange} />,
    );
    fireEvent.click(group("filterName").getByRole("button", { name: "友人" }));
    expect(onChange).toHaveBeenLastCalledWith({ names: ["友人"] });
    rerender(
      <ConnectionsFilters
        {...base}
        value={{ names: ["友人"] }}
        onChange={onChange}
      />,
    );
    fireEvent.click(group("filterName").getByRole("button", { name: "友人" }));
    expect(onChange).toHaveBeenLastCalledWith({ names: [] });
  });

  it("名前がない時は名前の欄だけを省く", () => {
    render(<ConnectionsFilters {...base} labels={[]} />);
    expect(
      screen.queryByRole("group", { name: "codex.connections.filterName" }),
    ).toBeNull();
    expect(screen.getAllByRole("group")).toHaveLength(2);
  });

  it("shows All beside fields with no selections", () => {
    render(<ConnectionsFilters {...base} />);
    expect(screen.getAllByText("codex.connections.filterAll")).toHaveLength(3);
  });

  it("読み取りに成功した時は空の集合でも根拠の欄を出し、ほかの条件と併用できる", () => {
    const value = { evidenceRelationIds: new Set<string>(), names: ["友人"] };
    const onChange = vi.fn();
    render(<ConnectionsFilters {...base} value={value} onChange={onChange} />);
    expect(screen.getAllByRole("group")).toHaveLength(4);
    expect(screen.getByText("codex.connections.filterEvidence")).toBeTruthy();
    fireEvent.click(
      group("filterEvidence").getByRole("button", {
        name: "codex.connections.filterUnrecorded",
      }),
    );
    expect(onChange).toHaveBeenCalledWith({
      ...value,
      evidence: ["unrecorded"],
    });
  });

  it("shows direction and kind choices using the screen copy keys", () => {
    render(<ConnectionsFilters {...base} />);
    for (const key of [
      "dirForward",
      "dirReverse",
      "dirNone",
      "kindCharacter",
      "kindLocation",
      "kindItem",
      "kindLore",
    ])
      expect(
        group(
          key.startsWith("dir") ? "filterDirection" : "filterKind",
        ).getByRole("button", { name: `codex.connections.${key}` }),
      ).toBeInTheDocument();
  });

  it("renders filters only for result states that include results", () => {
    const { rerender } = render(
      <ConnectionsFilters {...base} result={{ kind: "not_connected" }} />,
    );
    expect(screen.getAllByRole("group")).toHaveLength(3);
    rerender(
      <ConnectionsFilters
        {...base}
        result={{ kind: "endpoint_unavailable" }}
      />,
    );
    expect(screen.queryByRole("group")).toBeNull();
    for (const kind of [
      "cutoff_paths",
      "cutoff_expansions",
      "no_path_within_limit",
      "filter_zero",
    ] as const) {
      rerender(
        <ConnectionsFilters
          {...base}
          result={
            kind === "no_path_within_limit"
              ? { kind, maxHops: 6 }
              : kind === "filter_zero"
                ? { kind }
                : { kind, paths: [] }
          }
        />,
      );
      expect(screen.getAllByRole("group")).toHaveLength(3);
    }
  });
});
