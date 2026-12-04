// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CodexEntry } from "../api";

// i18n: return the key so we can assert on stable identifiers.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const { entriesHolder } = vi.hoisted(() => ({
  entriesHolder: { entries: [] as CodexEntry[] },
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (
    selector: (s: {
      entries: CodexEntry[];
      loadEntries: () => Promise<void>;
    }) => unknown,
  ) =>
    selector({
      entries: entriesHolder.entries,
      loadEntries: vi.fn().mockResolvedValue(undefined),
    }),
}));

// RelationSection (階層/親子) async deps — keep them inert on mount.
vi.mock("../relationApi", () => ({
  listDismissedRelationIds: vi.fn().mockResolvedValue([]),
  dismissRelation: vi.fn(),
  undismissRelation: vi.fn(),
  setParentRelation: vi.fn(),
}));
vi.mock("../rustMatcher", () => ({
  findMentionedEntriesAsync: vi.fn().mockResolvedValue([]),
}));
vi.mock("../prosemirrorTextExtractor", () => ({
  extractPlainText: () => "",
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: {
    getState: () => ({ isReplaying: false, push: vi.fn() }),
  },
}));

// CodexTypedRelationsSection (関係/対人) async deps.
vi.mock("../codexRelationApi", () => ({
  listCodexRelationsForEntry: vi.fn().mockResolvedValue([]),
  deleteCodexRelation: vi.fn(),
  createCodexRelation: vi.fn(),
  findCodexRelationExact: vi.fn().mockResolvedValue(undefined),
}));

import { RelationsTab } from "./RelationsTab";
import { RelationSection } from "./RelationSection";
import { setParentRelation } from "../relationApi";
import { findMentionedEntriesAsync } from "../rustMatcher";

function makeEntry(id: string, name: string): CodexEntry {
  return {
    id,
    projectId: "p1",
    parentId: null,
    type: "character",
    name,
    content: "{}",
    childrenBudget: "compact",
  } as unknown as CodexEntry;
}

const self = makeEntry("e1", "主人公");

beforeEach(() => {
  vi.clearAllMocks();
  entriesHolder.entries = [self];
});

describe("RelationsTab", () => {
  it("renders 階層(親子) and 関係(対人) as distinct sections with their own descriptions", async () => {
    render(
      <RelationsTab
        entry={self}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );

    expect(await screen.findByText("codex.relation.title")).toBeInTheDocument();
    expect(
      screen.getByText("codex.relation.hierarchyDesc"),
    ).toBeInTheDocument();
    expect(screen.getByText("codex.relation.typedTitle")).toBeInTheDocument();
    expect(screen.getByText("codex.relation.typedDesc")).toBeInTheDocument();
  });

  it("places the children-context budget inside the 階層(親子) group, before 関係(対人)", async () => {
    render(
      <RelationsTab
        entry={self}
        childrenBudget="compact"
        onChildrenBudgetChange={() => {}}
      />,
    );

    const hierarchyTitle = await screen.findByText("codex.relation.title");
    const budgetLabel = screen.getByText("codex.childrenBudget.label");
    const relationTitle = screen.getByText("codex.relation.typedTitle");

    // DOM order must be: 階層 heading → children budget → 関係 heading,
    // so the budget reads as part of the hierarchy section, not the relations.
    expect(
      hierarchyTitle.compareDocumentPosition(budgetLabel) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      budgetLabel.compareDocumentPosition(relationTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("RelationSection child candidates", () => {
  it("excludes the parent and grandparent from both candidate lists", async () => {
    const user = userEvent.setup();
    const entry = { ...self, parentId: "parent" };
    const grandparent = makeEntry("grandparent", "候補の祖父");
    const parent = {
      ...makeEntry("parent", "候補の親"),
      parentId: "grandparent",
    };
    const sibling = {
      ...makeEntry("sibling", "候補の兄弟"),
      parentId: "parent",
    };
    const unrelated = makeEntry("unrelated", "候補の無関係");
    entriesHolder.entries = [entry, grandparent, parent, sibling, unrelated];
    vi.mocked(findMentionedEntriesAsync).mockResolvedValueOnce(
      entriesHolder.entries,
    );

    render(<RelationSection entry={entry} />);

    const heading = await screen.findByText("codex.relation.suggestions");
    const suggestions = within(heading.parentElement!);
    expect(suggestions.getAllByTitle("codex.relation.addAsChild")).toHaveLength(
      2,
    );
    expect(suggestions.getByText(sibling.name)).toBeInTheDocument();
    expect(suggestions.getByText(unrelated.name)).toBeInTheDocument();
    expect(suggestions.queryByText(parent.name)).not.toBeInTheDocument();
    expect(suggestions.queryByText(grandparent.name)).not.toBeInTheDocument();

    await user.click(
      screen.getByRole("button", { name: "codex.relation.addChild" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "codex.relation.searchPlaceholder" }),
      "候補",
    );
    expect(
      screen
        .getAllByRole("button", { name: /候補の/ })
        .map((button) => button.textContent),
    ).toEqual([
      expect.stringContaining(sibling.name),
      expect.stringContaining(unrelated.name),
    ]);
  });

  it("stops at a repeated ancestor and still lets the user detach a parent", async () => {
    const user = userEvent.setup();
    const entry = { ...self, parentId: "parent" };
    const parent = { ...makeEntry("parent", "親"), parentId: "grandparent" };
    const grandparent = {
      ...makeEntry("grandparent", "祖父"),
      parentId: "parent",
    };
    entriesHolder.entries = [entry, parent, grandparent];

    const { rerender } = render(<RelationSection entry={entry} />);
    expect(screen.getByText(parent.name)).toBeInTheDocument();

    await user.click(screen.getByTitle("codex.relation.removeParent"));
    expect(setParentRelation).toHaveBeenCalledWith(entry.id, null);

    rerender(<RelationSection entry={parent} />);
    await user.click(screen.getByTitle("codex.relation.removeParent"));
    expect(setParentRelation).toHaveBeenCalledWith(parent.id, null);
  });
});
