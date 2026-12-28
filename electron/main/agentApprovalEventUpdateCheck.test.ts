import { expect, it } from "vitest";
import {
  agentApprovalCardFieldNames,
  checkAgentEventUpdateApproval,
} from "./agentApprovalEventUpdateCheck.js";
import { buildAgentEventUpdateHumanApproval } from "./agentEventUpdateHumanApproval.js";

const eventId = "event";
const title = { eventId, path: "/title" };
const note = { eventId, path: "/note" };
const kind = { eventId, path: "/kind" };
const fields = [
  { path: "/title", after: "保存する値" },
  { path: "/note", after: null },
  { path: "/kind", after: "event" },
  { path: "/startTime", after: 123 },
];
const preview = {
  status: "preview",
  classification: "needs-approval",
  eventTitle: "表示用の題",
  eventVersion: 7,
  eventFingerprint: "fingerprint",
  approvalFields: [title, note],
  touchedFields: [title, note, kind],
  plannedState: { fields },
};
const allow = { ...preview, classification: "allow", approvalFields: [] };
const facts = {
  eventId,
  projectId: "project",
  approvalId: "approval",
  toolCallId: "call",
  approvedAt: 1234,
  shownFields: ["title", "note", "kind", "startTime"],
};
const input = { ...facts, shownPreview: preview, currentPreview: preview };
const refused = { kind: "refused" };
const approval = {
  kind: "approval",
  approval: {
    approvalId: "approval",
    operation: "event.update",
    projectId: "project",
    eventId,
    approvedPaths: [title, note],
    eventVersion: 7,
    eventFingerprint: "fingerprint",
    toolCallId: "call",
    approvedAt: 1234,
  },
};

it("項目のカードだけから表示した欄の名前を取る", () => {
  expect(
    agentApprovalCardFieldNames({
      layout: "fields",
      toolName: "update_event",
      target: null,
      fields: [
        { field: "title", before: null, after: { kind: "text", text: "題" } },
      ],
    }),
  ).toEqual(["title"]);
  expect(
    agentApprovalCardFieldNames({
      layout: "tree",
      toolName: "apply_ai_tree_plan",
      changes: [],
    }),
  ).toBeNull();
});

it("同じ下見では作者の欄にだけ承認の印を作り、題と保存値を返さない", () => {
  const original = structuredClone(input);
  expect(
    checkAgentEventUpdateApproval({
      ...facts,
      shownPreview: allow,
      currentPreview: allow,
    }),
  ).toStrictEqual({ kind: "not-required" });
  const result = checkAgentEventUpdateApproval(input);
  expect(result).toStrictEqual(approval);
  expect(JSON.stringify(result)).not.toMatch(/表示用の題|保存する値/);
  expect(input).toStrictEqual(original);
});

it("照合後に再読込側の版と指紋が変わっても、印にはカード時点の値を使う", () => {
  const currentPreview = new Proxy(
    { ...preview },
    {
      getOwnPropertyDescriptor(target, key) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === "eventVersion") target.eventVersion++;
        if (key === "eventFingerprint") target.eventFingerprint = "later";
        return descriptor;
      },
    },
  );
  expect(
    checkAgentEventUpdateApproval({ ...input, currentPreview }),
  ).toStrictEqual(approval);
});

it("欄と保存値の並びだけが違っても同じ印を作る", () => {
  expect(
    checkAgentEventUpdateApproval({
      ...input,
      shownPreview: {
        ...preview,
        approvalFields: [...preview.approvalFields].reverse(),
        touchedFields: [...preview.touchedFields].reverse(),
        plannedState: { fields: [...fields].reverse() },
      },
    }),
  ).toStrictEqual(approval);
});

it.each([
  [
    "仮の開始日",
    {
      plannedState: {
        fields: [...fields.slice(0, 3), { path: "/startTime", after: 124 }],
      },
    },
  ],
  ["保存欄の数", { plannedState: { fields: fields.slice(1) } }],
  [
    "保存欄の名前",
    {
      plannedState: {
        fields: [...fields.slice(0, 3), { path: "/endTime", after: 123 }],
      },
    },
  ],
  ["版", { eventVersion: 8 }],
  ["指紋", { eventFingerprint: "other" }],
  ["承認が要る欄の追加", { approvalFields: [title, note, kind] }],
  ["承認が要る欄の減少", { approvalFields: [note] }],
  [
    "触る欄の追加",
    { touchedFields: [title, note, kind, { eventId, path: "/precision" }] },
  ],
  ["触る欄の減少", { touchedFields: [title, note] }],
] as const)("%sだけが違えば印を作れない", (_, change) => {
  const currentPreview = { ...preview, ...change };
  expect(
    buildAgentEventUpdateHumanApproval({ ...facts, preview: currentPreview })
      .kind,
  ).toBe("approval");
  expect(checkAgentEventUpdateApproval({ ...input, currentPreview })).toEqual(
    refused,
  );
});

it.each([
  ["下見なし", undefined],
  ["null", null],
  ["配列", []],
  ["変更なし", { ...preview, status: "no-change" }],
  ["承認欄なし", { ...preview, approvalFields: undefined }],
  ["触る欄の型", { ...preview, touchedFields: {} }],
  [
    "別の出来事",
    { ...preview, approvalFields: [title, { ...note, eventId: "other" }] },
  ],
  ["承認欄の重複", { ...preview, approvalFields: [title, title] }],
  ["触る欄の重複", { ...preview, touchedFields: [title, note, note] }],
  ["保存予定なし", { ...preview, plannedState: {} }],
  ["保存欄の型", { ...preview, plannedState: { fields: "title" } }],
  [
    "保存欄の名前",
    { ...preview, plannedState: { fields: [{ path: 7, after: null }] } },
  ],
  ["保存値なし", { ...preview, plannedState: { fields: [{ path: "/note" }] } }],
  [
    "保存値の型",
    { ...preview, plannedState: { fields: [{ path: "/note", after: {} }] } },
  ],
  [
    "保存欄の重複",
    { ...preview, plannedState: { fields: [fields[0], fields[0]] } },
  ],
  [
    "読めない欄",
    {
      ...preview,
      get plannedState() {
        throw new Error();
      },
    },
  ],
] as const)("不正な下見は照合できない：%s", (_, invalid) => {
  expect(
    checkAgentEventUpdateApproval({ ...input, shownPreview: invalid }),
  ).toEqual(refused);
  expect(
    checkAgentEventUpdateApproval({ ...input, currentPreview: invalid }),
  ).toEqual(refused);
  expect(
    checkAgentEventUpdateApproval({
      ...facts,
      shownPreview: invalid,
      currentPreview: invalid,
    }),
  ).toEqual(refused);
});

it.each(["allow", "unknown"])(
  "欄が同じでも表示時の分類だけが %s なら印を作らない",
  (classification) => {
    expect(
      checkAgentEventUpdateApproval({
        ...input,
        shownPreview: { ...preview, classification },
      }),
    ).toStrictEqual(refused);
  },
);

it("承認が新たに必要な時やロック中は承認しない", () => {
  expect(
    checkAgentEventUpdateApproval({ ...input, shownPreview: allow }),
  ).toEqual(refused);
  expect(
    checkAgentEventUpdateApproval({
      ...input,
      currentPreview: { ...preview, classification: "locked" },
    }),
  ).toEqual(refused);
});

it("出来事の識別子と表示した欄を確認できなければ承認しない", () => {
  for (const id of ["", null, 42, "other"]) {
    expect(checkAgentEventUpdateApproval({ ...input, eventId: id })).toEqual(
      refused,
    );
  }
  expect(
    checkAgentEventUpdateApproval({ ...input, shownFields: ["note"] }),
  ).toEqual(refused);
  expect(
    checkAgentEventUpdateApproval({
      ...facts,
      shownPreview: allow,
      currentPreview: allow,
      shownFields: null,
    }),
  ).toEqual(refused);
});
