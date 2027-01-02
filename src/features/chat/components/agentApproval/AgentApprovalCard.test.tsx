// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type {
  AgentApprovalCard as Card,
  AgentApprovalChangedEvent,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import AgentApprovalCard from "./AgentApprovalCard";
import {
  fieldLabelKey,
  headingKey,
  valueLines,
  type ValueContext,
} from "./agentApprovalCardModel";
import { AGENT_APPROVAL_TRANSLATIONS } from "./agentApprovalTranslations";
import type { AgentApprovalCardApi } from "./useAgentApprovalCard";

const i18nMock = vi.hoisted(() => {
  const usedKeys = new Set<string>();
  const t = (key: string, options?: { name?: string }) => {
    usedKeys.add(key);
    return options?.name ? `${key}:${options.name}` : key;
  };
  return { usedKeys, t, i18n: { language: "ja" } };
});
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: i18nMock.t, i18n: i18nMock.i18n }),
}));
const chronicle = vi.hoisted(() => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));
vi.mock("@/features/chronicle/api", () => chronicle);

const K = "chat.agentApproval";
const ref = (id: string, label: string | null) => ({ id, label });
const text = (value: string) => ({ kind: "text" as const, text: value });

const UPDATE: Card = {
  layout: "fields",
  toolName: "update_codex_entry",
  target: ref("c1", "灯台守"),
  fields: [
    { field: "summary", before: text("古い概要"), after: text("新しい概要") },
    { field: "aliases", before: null, after: { kind: "texts", texts: ["守"] } },
  ],
};

const DELETE: Card = {
  layout: "delete",
  toolName: "delete_event",
  target: ref("e1", "嵐の夜"),
  fields: [{ field: "title", before: text("嵐の夜"), after: null }],
  removals: {
    complete: true,
    participants: [{ entry: ref("c1", "灯台守"), role: "目撃者" }],
    scenes: [ref("s1", "")],
    relations: [{ cause: ref("e1", "嵐の夜"), effect: ref("e2", "難破") }],
  },
};

const awaiting = (
  card: Card,
  expiresAt = new Date(Date.now() + 30 * 60_000).toISOString(),
): AgentApprovalGetResult => ({
  kind: "awaiting",
  interactionId: "i1",
  executionId: "x1",
  chatMessageId: "m1",
  toolCallId: "t1",
  expiresAt,
  card,
});
const closed = (
  state: "approved" | "rejected" | "superseded" | "cancelled" | "suspended",
): AgentApprovalGetResult => ({ kind: "closed", interactionId: "i1", state });

function fakeApi(first: AgentApprovalGetResult) {
  const listeners = new Set<(event: AgentApprovalChangedEvent) => void>();
  const api = {
    get: vi.fn<AgentApprovalCardApi["get"]>(async () => first),
    answer: vi.fn<AgentApprovalCardApi["answer"]>(async () => "accepted"),
    onChanged: vi.fn<AgentApprovalCardApi["onChanged"]>((listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    }),
  };
  const changed = (interactionId = "i1") =>
    act(async () => {
      for (const listener of listeners)
        listener({ projectId: "p1", interactionId });
    });
  return { api, listeners, changed };
}

async function mount(api: AgentApprovalCardApi) {
  const view = render(
    <AgentApprovalCard projectId="p1" interactionId="i1" api={api} />,
  );
  await act(async () => {});
  return view;
}

const click = (name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
const approveButton = () =>
  screen.queryByRole("button", { name: `${K}.approve` });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AgentApprovalCard", () => {
  it("groups all codex update fields without owners under protected only", async () => {
    await mount(fakeApi(awaiting(UPDATE)).api);

    const heading = screen.getByRole("heading");
    expect(heading).toHaveTextContent(`${K}.owner.protected`);
    const group = within(heading.parentElement!);
    expect(group.getByTestId("approval-after-summary")).toBeInTheDocument();
    expect(group.getByTestId("approval-after-aliases")).toBeInTheDocument();
  });

  it("shows both sides, sends only the decision and waits for the outcome", async () => {
    const { api, changed } = fakeApi(awaiting(UPDATE));
    await mount(api);

    expect(screen.getByTestId("approval-before-summary")).toHaveTextContent(
      "古い概要",
    );
    expect(screen.getByTestId("approval-after-summary")).toHaveTextContent(
      "新しい概要",
    );
    expect(screen.getByTestId("approval-before-aliases")).toHaveTextContent(
      `${K}.empty`,
    );
    expect(screen.getByText(`${K}.waiting`)).toBeInTheDocument();

    await click(`${K}.approve`);
    expect(api.answer).toHaveBeenCalledWith({
      projectId: "p1",
      interactionId: "i1",
      decision: "approved",
    });
    // 受け取りの直後の get が回答待ちのままでも、ボタンは戻さない。
    expect(screen.getByText(`${K}.answered`)).toBeInTheDocument();
    expect(approveButton()).toBeNull();

    api.get.mockResolvedValue(closed("approved"));
    await changed();
    expect(screen.getByText(`${K}.approved`)).toBeInTheDocument();
  });

  it("closes without a result when main no longer knows the outcome", async () => {
    const { api, changed } = fakeApi(awaiting(UPDATE));
    await mount(api);
    await click(`${K}.reject`);
    expect(api.answer).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "rejected" }),
    );
    api.get.mockResolvedValue({ kind: "unavailable" });
    await changed();
    expect(screen.queryByTestId("agent-approval-card")).toBeNull();
  });

  it.each([
    ["superseded", `${K}.superseded`],
    ["suspended", `${K}.interrupted`],
    ["rejected", `${K}.rejected`],
  ] as const)("shows the closed state %s", async (state, message) => {
    const { api } = fakeApi(closed(state));
    await mount(api);
    expect(screen.getByRole("status")).toHaveTextContent(message);
    expect(approveButton()).toBeNull();
  });

  it("shows nothing for a cancelled request", async () => {
    const { api } = fakeApi(closed("cancelled"));
    await mount(api);
    expect(screen.queryByTestId("agent-approval-card")).toBeNull();
  });

  it("lists every deletion effect and names untitled rows", async () => {
    const { api } = fakeApi(awaiting(DELETE));
    await mount(api);
    const removals = screen.getByTestId("approval-removals");
    expect(removals).toHaveTextContent("灯台守（目撃者）");
    expect(removals).toHaveTextContent("common.untitled");
    expect(removals).toHaveTextContent("嵐の夜 → 難破");
    expect(approveButton()).not.toBeNull();
  });

  it.each([
    [
      "a deletion whose effects are not complete",
      {
        ...DELETE,
        removals: { ...DELETE.removals, complete: false },
      } as unknown as Card,
      `${K}.incomplete`,
    ],
    [
      "a deletion with an unreadable effect",
      {
        ...DELETE,
        removals: {
          complete: true,
          participants: [],
          scenes: [ref("s1", null)],
          relations: [],
        },
      } as Card,
      `${K}.incomplete`,
    ],
    [
      "a replacement that removes an unreadable participant",
      {
        layout: "participants",
        toolName: "set_event_participants",
        event: ref("e1", "嵐の夜"),
        complete: true,
        before: [{ entry: ref("c1", null), role: null }],
        after: [],
      } as Card,
      `${K}.incomplete`,
    ],
    [
      "an unknown layout",
      { layout: "other", toolName: "update_codex_entry" } as unknown as Card,
      `${K}.unknownCard`,
    ],
    [
      "a tool that does not belong to the layout",
      { ...UPDATE, toolName: "delete_event" } as unknown as Card,
      `${K}.unknownCard`,
    ],
    [
      "an unknown field",
      {
        ...UPDATE,
        fields: [{ field: "secret", before: null, after: null }],
      } as unknown as Card,
      `${K}.unknownCard`,
    ],
  ])("offers only rejection for %s", async (_name, card, message) => {
    const { api } = fakeApi(awaiting(card));
    await mount(api);
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(approveButton()).toBeNull();
    expect(
      screen.getByRole("button", { name: `${K}.reject` }),
    ).toBeInTheDocument();
  });

  it("does not offer approval until the first read succeeds", async () => {
    const { api } = fakeApi(awaiting(UPDATE));
    api.get.mockRejectedValueOnce(new Error("ipc"));
    await mount(api);
    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.loadFailed`);
    expect(approveButton()).toBeNull();
    await click("common.retry");
    expect(approveButton()).not.toBeNull();
  });

  it("keeps the shown card when a later read fails", async () => {
    const { api, changed } = fakeApi(awaiting(UPDATE));
    await mount(api);
    api.get.mockRejectedValue(new Error("ipc"));
    await changed();
    expect(approveButton()).not.toBeNull();
  });

  it("ignores another interaction's notice and a read that finishes late", async () => {
    const { api, changed } = fakeApi(awaiting(UPDATE));
    await mount(api);
    await changed("other");
    expect(api.get).toHaveBeenCalledTimes(1);

    let release!: (value: AgentApprovalGetResult) => void;
    api.get.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );
    await changed();
    api.get.mockResolvedValue(closed("superseded"));
    await changed();
    await act(async () => release(awaiting(UPDATE)));
    expect(screen.getByRole("status")).toHaveTextContent(`${K}.superseded`);
    expect(approveButton()).toBeNull();
  });

  it("sends one answer at a time and can send again after a failed call", async () => {
    const { api } = fakeApi(awaiting(UPDATE));
    let fail!: (error: Error) => void;
    api.answer.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    await mount(api);
    await click(`${K}.approve`);
    expect(approveButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: `${K}.reject` })).toBeDisabled();
    await click(`${K}.approve`);
    expect(api.answer).toHaveBeenCalledTimes(1);

    await act(async () => fail(new Error("ipc")));
    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.sendFailed`);
    expect(approveButton()).toBeEnabled();
  });

  it.each(["unknown", "mismatch"] as const)(
    "says the request is no longer valid after %s",
    async (result) => {
      const { api, changed } = fakeApi(awaiting(UPDATE));
      api.answer.mockResolvedValue(result);
      await mount(api);
      await click(`${K}.approve`);
      await changed();
      expect(screen.getByRole("status")).toHaveTextContent(`${K}.invalid`);
      expect(approveButton()).toBeNull();
    },
  );

  it("offers approval again when an interrupted request is reopened", async () => {
    const { api, changed } = fakeApi(awaiting(UPDATE));
    await mount(api);
    await click(`${K}.approve`);
    api.get.mockResolvedValue(closed("suspended"));
    await changed();
    api.get.mockResolvedValue(awaiting(UPDATE));
    await changed();
    expect(approveButton()).not.toBeNull();
  });

  it("reads again after the expiry time even without a notice", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi(
      awaiting(UPDATE, new Date(Date.now() + 5_000).toISOString()),
    );
    await mount(api);
    api.get.mockResolvedValue(closed("suspended"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(`${K}.interrupted`);
  });

  it("unsubscribes and drops late results when it is removed", async () => {
    const { api, listeners } = fakeApi(awaiting(UPDATE));
    const view = await mount(api);
    view.unmount();
    expect(listeners.size).toBe(0);
  });

  const DATED: Card = {
    layout: "fields",
    toolName: "create_event",
    target: null,
    fields: [
      { field: "startTime", before: null, after: { kind: "number", value: 0 } },
      {
        field: "startMinute",
        before: null,
        after: { kind: "number", value: 605 },
      },
    ],
  };

  it("shows unknown rather than exact for an undated create preview", async () => {
    const { api } = fakeApi(
      awaiting({
        ...DATED,
        fields: [
          { field: "startTime", before: null, after: null },
          {
            field: "precision",
            before: null,
            after: { kind: "text", text: "unknown" },
          },
        ],
      }),
    );
    await mount(api);
    const precision = screen.getByTestId("approval-after-precision");
    expect(precision).toHaveTextContent("chronicle.precision.unknown");
    expect(precision).not.toHaveTextContent("chronicle.precision.exact");
  });

  it("formats dates with the project calendar before offering approval", async () => {
    chronicle.getProjectCalendar.mockResolvedValue({});
    chronicle.calendarFromRow.mockReturnValue({
      daysPerYear: 360,
      seasonBoundaries: [],
      startYear: 1200,
    });
    const { api } = fakeApi(awaiting(DATED));
    await mount(api);
    expect(screen.getByTestId("approval-after-startTime")).toHaveTextContent(
      "1200",
    );
    expect(screen.getByTestId("approval-after-startMinute")).toHaveTextContent(
      "10:05",
    );
    expect(approveButton()).not.toBeNull();
  });

  it("says a rejection was not sent when the calendar cannot be read", async () => {
    chronicle.getProjectCalendar.mockRejectedValue(new Error("db"));
    const { api } = fakeApi(awaiting(DATED));
    api.answer.mockRejectedValueOnce(new Error("ipc"));
    await mount(api);
    await click(`${K}.reject`);
    expect(screen.getByText(`${K}.sendFailed`)).toBeInTheDocument();
    expect(approveButton()).toBeNull();
  });

  it("does not offer approval when the calendar cannot be read", async () => {
    chronicle.getProjectCalendar.mockRejectedValue(new Error("db"));
    const { api } = fakeApi(awaiting(DATED));
    await mount(api);
    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.loadFailed`);
    expect(approveButton()).toBeNull();
    expect(
      screen.getByRole("button", { name: `${K}.reject` }),
    ).toBeInTheDocument();
  });

  it.each([
    ["an update without a target", { ...UPDATE, target: null }],
    ["a creation with a target", { ...UPDATE, toolName: "create_snippet" }],
    ["no fields", { ...UPDATE, fields: [] }],
    [
      "no tree changes",
      { layout: "tree", toolName: "apply_ai_tree_plan", changes: [] },
    ],
    [
      "an unknown node type",
      {
        layout: "tree",
        toolName: "apply_ai_tree_plan",
        changes: [
          {
            op: "create",
            tempId: "n1",
            nodeType: "volume",
            title: "t",
            synopsis: null,
            parent: null,
            position: { kind: "last" },
          },
        ],
      },
    ],
  ])("does not offer approval for %s", async (_name, card) => {
    const { api } = fakeApi(awaiting(card as unknown as Card));
    await mount(api);
    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.unknownCard`);
    expect(approveButton()).toBeNull();
  });

  it("reads once after the expiry even if main still says awaiting", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi(
      awaiting(UPDATE, new Date(Date.now() + 5_000).toISOString()),
    );
    await mount(api);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("reads once more after an answer when no notice arrives", async () => {
    vi.useFakeTimers();
    const { api } = fakeApi(awaiting(UPDATE));
    await mount(api);
    await click(`${K}.approve`);
    api.get.mockResolvedValue(closed("approved"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(`${K}.approved`);
  });

  it("shows the closed state when the answer found no waiting request", async () => {
    const { api } = fakeApi(awaiting(UPDATE));
    api.answer.mockResolvedValue("unknown");
    await mount(api);
    api.get.mockResolvedValue(closed("superseded"));
    await click(`${K}.approve`);
    expect(screen.getByRole("status")).toHaveTextContent(`${K}.superseded`);
  });

  it("drops the previous request when the target changes", async () => {
    const { api } = fakeApi(awaiting(UPDATE));
    const view = await mount(api);
    api.get.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      view.rerender(
        <AgentApprovalCard projectId="p1" interactionId="i2" api={api} />,
      );
    });
    expect(screen.getByRole("status")).toHaveTextContent(`${K}.loading`);
    expect(approveButton()).toBeNull();
  });

  it("uses only translation keys that exist in both languages", async () => {
    i18nMock.usedKeys.clear();
    const context: ValueContext = {
      t: i18nMock.t,
      lang: "ja",
      toolName: "update_event",
      calendar: null,
    };
    const codes = {
      type: ["character", "location", "item", "lore"],
      kind: ["generic", "birth", "death"],
      precision: ["exact", "approx", "unknown"],
      dateOrigin: ["app-provisional"],
      startGranularity: ["none", "season", "year", "month", "day", "time"],
      endGranularity: ["none", "season", "year", "month", "day", "time"],
      loadBearing: ["critical", "supporting", "optional"],
    } as const;
    for (const [field, values] of Object.entries(codes))
      for (const value of values)
        expect(
          valueLines(field as keyof typeof codes, text(value), context),
        ).not.toEqual([value]);
    const fields = [
      "type name summary content aliases parentId title intent notes",
      "loadBearing payoffConfirmed abandoned sceneId note kind precision dateOrigin",
      "primaryCodexId locationCodexId startTime endTime startMinute endMinute",
      "startGranularity endGranularity revealSceneId participantCodexIds",
      "sceneIds",
    ]
      .join(" ")
      .split(" ") as Parameters<typeof fieldLabelKey>[0][];
    for (const field of fields) {
      i18nMock.t(fieldLabelKey(field, "update_event"));
      i18nMock.t(fieldLabelKey(field, "create_snippet"));
    }
    expect(ja.chronicle.dateOriginLabel).toBe("日付の由来");
    expect(en.chronicle.dateOriginLabel).toBe("Date origin");
    expect(ja.chronicle.dateOrigin.provisional).toBe("アプリが仮に入れた日付");
    expect(en.chronicle.dateOrigin.provisional).toBe(
      "Provisional date added by the app",
    );
    valueLines("abandoned", { kind: "flag", value: true }, context);
    valueLines("abandoned", { kind: "flag", value: false }, context);
    valueLines("notes", null, context);
    expect(valueLines("loadBearing", null, context)).toEqual([
      "foreshadow.loadBearing.unset",
    ]);

    const link = {
      layout: "scene_link",
      scene: ref("s1", "s"),
      event: ref("e1", "e"),
    } as const;
    const relation = {
      layout: "event_relation",
      cause: ref("e1", "e"),
      effect: ref("e2", "f"),
    } as const;
    const position = { kind: "first" } as const;
    const cards: Card[] = [
      UPDATE,
      { ...UPDATE, toolName: "create_codex_entry", target: null },
      DELETE,
      {
        ...DELETE,
        removals: {
          complete: true,
          participants: [],
          scenes: [],
          relations: [],
        },
      },
      {
        ...link,
        event: ref("e1", null),
        toolName: "stamp_scene_event",
        linkedBefore: false,
        kind: "draw",
      },
      {
        ...link,
        toolName: "stamp_scene_event",
        linkedBefore: false,
        kind: "touch",
      },
      {
        ...link,
        toolName: "stamp_scene_event",
        linkedBefore: false,
        kind: "unclassified",
      },
      { ...link, toolName: "unstamp_scene_event", linkedBefore: true },
      { ...relation, toolName: "add_event_relation", relatedBefore: false },
      { ...relation, toolName: "remove_event_relation", relatedBefore: true },
      {
        layout: "participants",
        toolName: "set_event_participants",
        event: ref("e1", "e"),
        complete: true,
        before: [],
        after: [{ entry: ref("c1", "c"), role: null, retained: true }],
      },
      {
        layout: "tree",
        toolName: "apply_ai_tree_plan",
        changes: [
          ...(["folder", "scene", "note"] as const).map((nodeType) => ({
            op: "create" as const,
            tempId: nodeType,
            nodeType,
            title: "",
            synopsis: "s",
            parent: null,
            position,
          })),
          {
            op: "move",
            node: ref("s1", "s"),
            fromParent: null,
            toParent: null,
            position: { kind: "last" },
          },
          {
            op: "move",
            node: ref("s2", "s"),
            fromParent: ref("f1", "f"),
            toParent: null,
            position: { kind: "after", sibling: ref("s1", "s") },
          },
          {
            op: "rename",
            node: ref("s1", "s"),
            titleBefore: "a",
            titleAfter: "b",
          },
        ],
      },
      { ...DELETE, removals: { ...DELETE.removals, complete: false } } as never,
      { layout: "other" } as never,
    ];
    for (const card of cards) {
      if (card.layout !== ("other" as string)) i18nMock.t(headingKey(card));
      const { api } = fakeApi(awaiting(card));
      const view = await mount(api);
      view.unmount();
    }
    for (const state of ["approved", "rejected", "superseded", "suspended"]) {
      const { api } = fakeApi(closed(state as "approved"));
      (await mount(api)).unmount();
    }
    const failing = fakeApi(awaiting(UPDATE));
    failing.api.answer.mockRejectedValueOnce(new Error("ipc"));
    failing.api.answer.mockResolvedValue("mismatch");
    const view = await mount(failing.api);
    await click(`${K}.approve`);
    await click(`${K}.approve`);
    view.unmount();
    const answered = fakeApi(awaiting(UPDATE));
    const second = await mount(answered.api);
    await click(`${K}.reject`);
    second.unmount();
    const broken = fakeApi(awaiting(UPDATE));
    broken.api.get.mockRejectedValue(new Error("ipc"));
    (await mount(broken.api)).unmount();

    const lookup = (source: unknown, key: string) =>
      key
        .split(".")
        .reduce<unknown>(
          (node, part) => (node as Record<string, unknown>)?.[part],
          source,
        );
    for (const [language, base] of [
      ["ja", ja],
      ["en", en],
    ] as const) {
      const bundle = AGENT_APPROVAL_TRANSLATIONS[language];
      const missing = [...i18nMock.usedKeys].filter(
        (key) => typeof (lookup(bundle, key) ?? lookup(base, key)) !== "string",
      );
      expect(missing).toEqual([]);
    }
    // 文言の key を片方の言語だけに足さない。
    const leaves = (node: object, prefix = ""): string[] =>
      Object.entries(node).flatMap(([key, value]) =>
        typeof value === "string"
          ? [`${prefix}${key}`]
          : leaves(value as object, `${prefix}${key}.`),
      );
    expect(leaves(AGENT_APPROVAL_TRANSLATIONS.en)).toEqual(
      leaves(AGENT_APPROVAL_TRANSLATIONS.ja),
    );
    // 足した文言で使っていないものは残さない。
    expect(
      leaves(AGENT_APPROVAL_TRANSLATIONS.ja).filter(
        (key) => !i18nMock.usedKeys.has(key),
      ),
    ).toEqual([]);
  });

  it("shows the scene link kind only when provided", async () => {
    for (const [kind, label] of [
      ["draw", `${K}.link.kind.draw`],
      ["touch", `${K}.link.kind.touch`],
      ["unclassified", `${K}.link.kind.unclassified`],
      [undefined, null],
    ] as const) {
      const card: Card = {
        layout: "scene_link",
        toolName: "stamp_scene_event",
        scene: ref("s1", "第一章"),
        event: ref("e1", "嵐の夜"),
        linkedBefore: false,
        ...(kind ? { kind } : {}),
      };
      const { api } = fakeApi(awaiting(card));
      const view = await mount(api);
      const content = screen.getByTestId("agent-approval-card");
      if (label) expect(content).toHaveTextContent(label);
      else expect(content).not.toHaveTextContent(/chat\.agentApproval\.link\.kind/);
      view.unmount();
    }
  });

  it("shows link, relation, participant and tree changes", async () => {
    const cards: [Card, string[]][] = [
      [
        {
          layout: "scene_link",
          toolName: "unstamp_scene_event",
          scene: ref("s1", "第一章"),
          event: ref("e1", "嵐の夜"),
          linkedBefore: true,
        },
        ["第一章", "嵐の夜", `${K}.link.remove`, `${K}.link.linked`],
      ],
      [
        {
          layout: "event_relation",
          toolName: "add_event_relation",
          cause: ref("e1", "嵐の夜"),
          effect: ref("e2", "難破"),
          relatedBefore: false,
        },
        ["難破", `${K}.relation.add`, `${K}.relation.notRelated`],
      ],
      [
        {
          layout: "participants",
          toolName: "set_event_participants",
          event: ref("e1", "嵐の夜"),
          complete: true,
          before: [{ entry: ref("c1", "灯台守"), role: null }],
          after: [{ entry: ref("c2", "影"), role: null, retained: true }],
        },
        ["灯台守", `影 — ${K}.retained`],
      ],
      [
        {
          layout: "tree",
          toolName: "apply_ai_tree_plan",
          changes: [
            {
              op: "create",
              tempId: "n1",
              nodeType: "scene",
              title: "灯が消える",
              synopsis: "嵐で灯が消える。",
              parent: null,
              position: { kind: "after", sibling: ref("s1", "第一章") },
            },
            {
              op: "rename",
              node: ref("s2", "旧題"),
              titleBefore: "旧題",
              titleAfter: "新題",
            },
          ],
        },
        [
          "灯が消える",
          "嵐で灯が消える。",
          `${K}.tree.top`,
          `${K}.tree.after:第一章`,
          "旧題 → 新題",
        ],
      ],
    ];
    for (const [card, expected] of cards) {
      const { api } = fakeApi(awaiting(card));
      const view = await mount(api);
      const shown = screen.getByTestId("agent-approval-card");
      for (const value of expected) expect(shown).toHaveTextContent(value);
      expect(approveButton()).not.toBeNull();
      view.unmount();
    }
  });
});
