// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { RelationPath } from "../../../../electron/shared/codexRelationPaths";
import { ConnectionsResults } from "./ConnectionsResults";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: "ja" },
    t: (key: string, values?: Record<string, string | number>) => {
      if (key === "codex.connections.link" && values)
        return ` ${values.arrow} (${values.label}) ${values.arrow} `;
      if (key === "codex.connections.tooFar" && values)
        return `tooFar:${values.min}:${values.max}`;
      if (key === "codex.connections.cutoffPaths" && values)
        return `cutoffPaths:${values.limit}`;
      if (key === "codex.connections.depthNote" && values)
        return `depthNote:${values.max}`;
      if (key === "codex.connections.between" && values)
        return `between:${values.count}`;
      return key;
    },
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
  unverifiedEntryIds: new Set<string>(),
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
        unverifiedEntryIds={base.unverifiedEntryIds}
      />,
    );
    expect(container.textContent).toContain("cutoffPaths:20");
    expect(container.textContent).toContain("depthNote:5");
    expect(container.textContent).not.toContain(
      "codex.connections.cutoffExpansions",
    );
    const cutoffIndex = container.textContent!.indexOf("cutoffPaths:20");
    const firstPathIndex = container.textContent!.indexOf("始点0");
    expect(cutoffIndex).not.toBe(-1);
    expect(firstPathIndex).not.toBe(-1);
    expect(cutoffIndex).toBeLessThan(firstPathIndex);
    expect(container.textContent?.indexOf("始点1")).toBeGreaterThan(
      container.textContent?.indexOf("始点0"),
    );
    expect(screen.getAllByText(/始点/)).toHaveLength(20);
  });

  it("renders each non-list result with only its own state copy", () => {
    const cases = [
      {
        kind: "not_connected" as const,
        expected: "codex.connections.notConnected",
      },
      {
        kind: "no_path_within_limit" as const,
        maxHops: 6,
        expected: "tooFar:6:5",
      },
      {
        kind: "endpoint_unavailable" as const,
        expected: "chat.relationPath.notice9",
      },
      {
        kind: "cutoff_expansions" as const,
        paths: [],
        expected: "codex.connections.cutoffExpansions",
      },
      { kind: "searching" as const, expected: "codex.connections.searching" },
    ];
    const messages = [
      ...cases.map(({ expected }) => expected),
      "codex.connections.cutoffPaths",
    ];
    for (const result of cases) {
      const { container, unmount } = render(
        <ConnectionsResults result={result} {...base} />,
      );
      expect(container.textContent).toContain(result.expected);
      for (const message of messages) {
        if (message !== result.expected)
          expect(container.textContent).not.toContain(message);
      }
      unmount();
    }
  });

  it("shows filter-empty copy without saying the entries are disconnected", () => {
    const { container } = render(
      <ConnectionsResults result={{ kind: "filter_zero" }} {...base} />,
    );
    expect(container.textContent).toContain("codex.connections.filterZero");
    expect(container.textContent).toContain("codex.connections.filterZeroHint");
    expect(container.textContent).not.toContain("notConnected");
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
    expect(container.textContent).toContain("between:1");
  });

  it("並行する関係と逆向きの関係をそれぞれの番号で判定する", () => {
    const { container } = render(
      <ConnectionsResults
        {...base}
        result={{ kind: "list", paths: [path] }}
        evidenceRelationIds={new Set(["r2", "r3"])}
      />,
    );
    fireEvent.click(screen.getByText("codex.connections.showEvidence"));
    expect(container.textContent).toContain(
      "始点 → (友人) → 中間codex.connections.evidenceUnrecorded",
    );
    expect(container.textContent).toContain(
      "始点 ↔ (ally) ↔ 中間codex.connections.evidenceRecorded",
    );
    expect(container.textContent).toContain(
      "中間 ← (師弟) ← 終点codex.connections.evidenceRecorded",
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
