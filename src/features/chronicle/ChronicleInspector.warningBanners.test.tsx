// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import type { ComponentProps } from "react";
import type { EventRow } from "./api";
import { ChronicleInspector } from "./ChronicleInspector";
vi.mock("react-i18next", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-i18next")>();
  return {
    ...original,
    useTranslation: () => ({
      ...original.useTranslation(),
      t: (key: string) => key,
    }),
  };
});
vi.mock("./ChronicleDatePicker", () => ({ ChronicleDatePicker: () => null }));
vi.mock("./ChronicleDetailField", () => ({
  ChronicleDetailField: () => <div data-testid="detail-field" />,
}));
vi.mock("./CodexEntryPicker", () => ({
  CodexEntryPicker: ({
    ariaLabel,
    onChange,
  }: {
    ariaLabel?: string;
    onChange: (id: string) => void;
  }) => (
    <button
      type="button"
      data-testid="codex-picker"
      aria-label={ariaLabel}
      onClick={() => onChange("c2")}
    />
  ),
}));
vi.mock("./SceneLinkField", () => ({
  SceneLinkField: () => <div data-testid="scene-link" />,
}));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(async () => null),
}));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  PopoverContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

const NOW = "2026-06-27T00:00:00.000Z";
function ev(over: Partial<EventRow> = {}): EventRow {
  return {
    id: "ea",
    projectId: "p1",
    title: "出来事A",
    note: null,
    detail: null,
    ordinal: "a0",
    primaryCodexId: null,
    laneGroup: null,
    locationCodexId: null,
    startTime: 100,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "day",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    secret: false,
    revealSceneId: null,
    version: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

afterEach(cleanup);
const warnings: [string, Partial<ComponentProps<typeof ChronicleInspector>>][] =
  [
    ["chronicle.causalConflict", { hasCausalIssue: true }],
    [
      "chronicle.seasonConflictDetail",
      {
        conflicts: [
          {
            eventId: "ea",
            sceneId: "s",
            eventSeason: "spring",
            sceneSeasons: ["summer"],
          },
        ],
      },
    ],
    [
      "chronicle.ageConflictDetail",
      {
        ageConflicts: [
          {
            eventId: "ea",
            sceneId: "s",
            codexId: "c",
            computedAge: 20,
            ageWord: "teen",
            expectedRange: [13, 19],
          },
        ],
      },
    ],
    ["chronicle.twoPlacesConflict", { hasTwoPlacesIssue: true }],
  ];
it.each(warnings)("shows %s only for its own conflict", (key, issue) => {
  const props = {
    event: ev(),
    laneOptions: [],
    locations: [],
    scenes: [],
    calendar: { daysPerYear: 360, seasonBoundaries: [] },
    allEvents: [],
    onPatch: vi.fn(),
    onDelete: vi.fn(),
    onClose: vi.fn(),
    onLinkScene: vi.fn(),
    onUnlinkScene: vi.fn(),
    conflicts: [],
    ageConflicts: [],
    hasCausalIssue: false,
    hasTwoPlacesIssue: false,
  };
  const view = render(<ChronicleInspector {...props} />);
  expect(view.queryByText(key)).toBeNull();
  view.rerender(<ChronicleInspector {...props} {...issue} />);
  expect(view.queryByText(key)).not.toBeNull();
  for (const [other] of warnings)
    if (other !== key) expect(view.queryByText(other)).toBeNull();
});
