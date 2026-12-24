// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { RelationPath } from "../../../../electron/shared/codexRelationPaths";
import { ConnectionsResults } from "./ConnectionsResults";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: { arrow?: string; label?: string }) =>
      key === "codex.connections.link" && values
        ? ` ${values.arrow} (${values.label}) ${values.arrow} `
        : key,
  }),
}));

const base = {
  entryNames: new Map([
    ["a", "始点"],
    ["b", "中間"],
    ["c", "終点"],
  ]),
  relationDetails: new Map([
    [
      "r1",
      {
        label: "  友人  ",
        relationType: "friend",
        directionality: "directed" as const,
      },
    ],
    [
      "r2",
      { label: "", relationType: "ally", directionality: "symmetric" as const },
    ],
    [
      "r3",
      {
        label: "師弟",
        relationType: "mentor",
        directionality: "directed" as const,
      },
    ],
  ]),
  excludedEntryIds: new Set<string>(),
};
const path: RelationPath = {
  entryIds: ["a", "b", "c"],
  hops: [
    {
      fromId: "a",
      toId: "b",
      relations: [
        { relationId: "r1", reversed: false },
        { relationId: "r2", reversed: false },
      ],
    },
    {
      fromId: "b",
      toId: "c",
      relations: [{ relationId: "r3", reversed: true }],
    },
  ],
};

describe("ConnectionsResults", () => {
  it("shows cutoff copy above all 20 paths in supplied order", () => {
    const paths = Array.from({ length: 20 }, (_, index) => ({
      entryIds: [`a${index}`, `c${index}`],
      hops: [
        {
          fromId: `a${index}`,
          toId: `c${index}`,
          relations: [{ relationId: "r1", reversed: false }],
        },
      ],
    }));
    const entryNames = new Map(
      paths.flatMap((_, index) => [
        [`a${index}`, `始点${index}`],
        [`c${index}`, `終点${index}`],
      ]),
    );
    const { container } = render(
      <ConnectionsResults
        result={{ kind: "cutoff_paths", paths }}
        entryNames={entryNames}
        relationDetails={base.relationDetails}
        excludedEntryIds={base.excludedEntryIds}
      />,
    );
    expect(
      container.textContent?.indexOf("codex.connections.cutoffPaths"),
    ).toBeLessThan(container.textContent?.indexOf("始点0"));
    expect(container.textContent?.indexOf("始点1")).toBeGreaterThan(
      container.textContent?.indexOf("始点0"),
    );
    expect(screen.getAllByText(/始点/)).toHaveLength(20);
  });

  it("does not show not-connected copy on read failure", () => {
    const { container } = render(
      <ConnectionsResults result={{ kind: "read_error" }} {...base} />,
    );
    expect(container.textContent).toBe("chat.relationPath.notice10");
    expect(container.textContent).not.toContain("notConnected");
  });

  it("shows every parallel relation and the matching direction arrows", () => {
    const { container } = render(
      <ConnectionsResults result={{ kind: "list", paths: [path] }} {...base} />,
    );
    expect(container.textContent).toContain(
      " → (友人) →  ↔ (ally) ↔ 中間 ← (師弟) ← ",
    );
  });

  it("marks excluded entries and explains the path cannot be sent", () => {
    render(
      <ConnectionsResults
        result={{ kind: "list", paths: [path] }}
        {...base}
        excludedEntryIds={new Set(["b"])}
      />,
    );
    expect(screen.getAllByText("codex.connections.excludedTag")).toHaveLength(
      1,
    );
    expect(screen.getByText("chat.relationPath.notice8")).toBeInTheDocument();
  });

  it("uses direct wording for one hop and prevents long names overflowing", () => {
    const longPath: RelationPath = {
      entryIds: ["a", "c"],
      hops: [
        {
          fromId: "a",
          toId: "c",
          relations: [{ relationId: "r1", reversed: false }],
        },
      ],
    };
    const { container } = render(
      <ConnectionsResults
        result={{ kind: "list", paths: [longPath] }}
        {...base}
        entryNames={
          new Map([
            ["a", "あ".repeat(60)],
            ["c", "終点"],
          ])
        }
      />,
    );
    expect(container.textContent).toContain("codex.connections.direct");
    expect(container.querySelector(".min-w-0.break-words")).not.toBeNull();
  });
});
