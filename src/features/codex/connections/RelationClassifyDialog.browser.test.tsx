import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { CodexEntry } from "../api";

const io = vi.hoisted(() => ({
  classify: vi.fn(),
  edit: vi.fn(),
  read: vi.fn(),
  targets: [
    { id: "a", name: "A".repeat(240) },
    { id: "b", name: "B".repeat(240) },
    { id: "c", name: "C".repeat(240) },
  ],
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (select: (state: unknown) => unknown) =>
    select({ entries: [], completionTargets: io.targets }),
}));
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("./ConnectionsDialog", () => ({ ConnectionsDialog: () => null }));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => false,
}));
vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: () => ({ presentation: "enabled" }),
}));
vi.mock("../relationClassify/classifyRelations", () => ({
  ConfirmationError: class extends Error {},
  previewRelations: async () => ({
    relationNames: ["親子", "x".repeat(80)],
    existingCategories: ["家族"],
    excluded: 0,
    deferred: 0,
    route: { provider: "openai", model: "example" },
  }),
  classifyRelations: io.classify,
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: io.read,
}));
vi.mock("../relationClassify/editRelationCategory", () => ({
  listCategoryNames: async () => ["家族"],
  editRelationCategory: io.edit,
}));
import { ConnectionsEntry } from "./ConnectionsEntry";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

async function tabTo(element: HTMLElement) {
  for (
    let attempt = 0;
    attempt < 10 && document.activeElement !== element;
    attempt++
  )
    await userEvent.keyboard("{Tab}");
  expect(document.activeElement).toBe(element);
}

it("幅720pxで長い名前を表示し、キーボードで選択、送信、分類の変更ができる", async () => {
  await page.viewport(720, 800);
  io.classify.mockResolvedValue({
    kind: "result",
    tried: [],
    done: 2,
    skipped: 0,
    pending: 0,
    groups: [
      {
        name: "親子",
        category: "家族",
        relations: [
          {
            id: "edge",
            fromCodexId: "a",
            toCodexId: "b",
            directionality: "directed",
          },
          {
            id: "second",
            fromCodexId: "b",
            toCodexId: "c",
            directionality: "symmetric",
          },
        ],
      },
    ],
  });
  io.edit.mockResolvedValue(undefined);
  const first = {
    id: "edge",
    label: "親子",
    category: "Family",
    categorySource: "human",
  };
  io.read
    .mockResolvedValueOnce([
      first,
      { id: "second", label: "親子", category: "家族", categorySource: "ai" },
    ])
    .mockResolvedValueOnce([
      first,
      { id: "second", label: "親子", category: null, categorySource: null },
    ]);
  render(
    <ConnectionsEntry
      entry={{ id: "self", projectId: "project" } as CodexEntry}
    />,
  );
  const entry = await screen.findByRole("button", {
    name: "関係の名前を分類する",
  });
  await tabTo(entry);
  await userEvent.keyboard("{Enter}");
  const checkbox = await screen.findByRole(
    "checkbox",
    {
      name: /この回は送らない x+/,
    },
    { timeout: 8000 },
  );
  const dialog = screen.getByRole("dialog");
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  expect(
    screen.getByText("x".repeat(80)).getBoundingClientRect().right,
  ).toBeLessThanOrEqual(dialog.getBoundingClientRect().right);
  await tabTo(checkbox);
  await userEvent.keyboard(" ");
  expect(checkbox).toBeChecked();
  await tabTo(screen.getByRole("button", { name: "この名前を AI に送る" }));
  await userEvent.keyboard("{Enter}");
  const edits = await screen.findAllByRole("button", { name: "分類を変える" });
  expect(edits).toHaveLength(2);
  const [edit, second] = edits;
  for (const node of screen.getAllByText(/^[ABC]{240}$/, { selector: "bdi" })) {
    expect(node.getBoundingClientRect().right).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().right,
    );
    expect(node.parentElement!.scrollWidth).toBeLessThanOrEqual(
      node.parentElement!.clientWidth,
    );
  }
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  expect(io.classify).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ omitNames: new Set(["x".repeat(80)]) }),
  );
  await tabTo(edit);
  await userEvent.keyboard("{Enter}");
  const input = await screen.findByLabelText("分類");
  await waitFor(() => expect(document.activeElement).toBe(input));
  await userEvent.keyboard("Family{Enter}");
  await screen.findByText("自分で付けた分類");
  expect(io.edit).toHaveBeenCalledExactlyOnceWith("project", "edge", "Family", {
    name: "親子",
    category: "家族",
    source: "ai",
  });
  await tabTo(second);
  await userEvent.keyboard("{Enter}");
  await screen.findByLabelText("分類");
  await tabTo(screen.getByRole("button", { name: "未分類にする" }));
  await userEvent.keyboard("{Enter}");
  await screen.findByText("未分類");
  expect(io.edit).toHaveBeenLastCalledWith("project", "second", null, {
    name: "親子",
    category: "家族",
    source: "ai",
  });
});
