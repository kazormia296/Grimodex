import assert from "node:assert/strict";
import test from "node:test";
import {
  PRODUCT_CONTRACT_REQUIREMENTS,
  PRODUCT_DOMAIN_RULES,
  PRODUCT_JOURNEY_CATALOG,
} from "../electron/scripts/product-journey-catalog.mjs";
import { selectProductJourneys } from "../electron/scripts/product-journey-impact.mjs";
import { PRODUCT_JOURNEYS } from "../electron/scripts/product-journeys.mjs";
import { FIXED_PRODUCT_JOURNEY_SHARDS } from "../electron/scripts/product-journey-shards.mjs";
import {
  BULK_APPROVE_BUTTON_TESTID,
  BULK_APPROVE_RESULT_TESTID,
  CHRONICLE_EDITED_APPLY_JOURNEY_ID as ID,
  assertBulkApproveButtonIdle,
  assertBulkApproveResultText,
  assertBulkApprovalJudgement,
  assertBulkApprovalLeftUntouched,
  assertBulkApprovedChild,
  assertEditedChild,
  assertEditedChronicleApplied,
  assertHumanDerivedLineage,
  assertNoBulkApprovalTargets,
  assertSameApprovalActor,
  bulkApproveCountFromLabel,
  editProposalTitleInReview,
  REVISED_TITLE,
  clickEnabledApplyButton,
  clickEnabledBulkApproveButton,
} from "../electron/scripts/chronicle-edited-apply-product-journey.mjs";

const CONTRACT = "chronicle:extract-edit-approve-apply-reopen";
const EXISTING_ID = "chronicle-extract-review-apply-reopen";

test("the edited-apply journey is a distinct required catalog entry with its own contract", () => {
  assert.equal(ID, "chronicle-extract-edit-approve-apply-reopen");
  const entry = PRODUCT_JOURNEY_CATALOG.find((row) => row.id === ID);
  assert.ok(entry);
  assert.deepEqual(entry.contracts, [CONTRACT]);
  assert.deepEqual(entry.capabilities, ["electron", "napi"]);
  assert.deepEqual(entry.domains, ["chronicle-extraction"]);
  assert.notEqual(entry.required, false);
  assert.ok(PRODUCT_CONTRACT_REQUIREMENTS.some((row) => row.id === CONTRACT));
  assert.ok(
    PRODUCT_JOURNEYS.some(
      (row) => row.id === ID && typeof row.run === "function",
    ),
  );
  // The existing journey keeps its own id and contract.
  assert.deepEqual(
    PRODUCT_JOURNEY_CATALOG.find((row) => row.id === EXISTING_ID).contracts,
    ["chronicle:extract-review-apply-reopen"],
  );
  assert.deepEqual(
    PRODUCT_JOURNEYS.map((row) => row.id),
    PRODUCT_JOURNEY_CATALOG.map((row) => row.id),
    "runnable journeys follow catalog order",
  );
});

test("the edited-apply journey shares the Chronicle shard and stays after the existing journey", () => {
  const shard = FIXED_PRODUCT_JOURNEY_SHARDS.findIndex((ids) =>
    ids.includes(ID),
  );
  assert.equal(shard, 4, "fifth shard");
  assert.equal(FIXED_PRODUCT_JOURNEY_SHARDS[shard].length, 6);
  const ids = FIXED_PRODUCT_JOURNEY_SHARDS[shard];
  assert.equal(ids.indexOf(ID), ids.indexOf(EXISTING_ID) + 1);
  assert.equal(FIXED_PRODUCT_JOURNEY_SHARDS.flat().length, 37);
});

test("a Chronicle review UI or journey-script change selects both Chronicle journeys", () => {
  for (const changedPath of [
    "src/features/chronicle/ChronicleProposalReview.tsx",
    "src/application/narrative-extraction/chronicleV2Production.ts",
  ]) {
    const selected = selectProductJourneys({
      catalog: PRODUCT_JOURNEY_CATALOG,
      domainRules: PRODUCT_DOMAIN_RULES,
      changedPaths: [changedPath],
    });
    assert.ok(selected.journeyIds.includes(ID));
    assert.ok(selected.journeyIds.includes(EXISTING_ID));
    assert.equal(selected.fallback, false);
  }
  for (const changedPath of [
    "electron/scripts/chronicle-edited-apply-product-journey.mjs",
    "scripts/chronicle-edited-apply-product-journey.test.mjs",
  ]) {
    const selected = selectProductJourneys({
      catalog: PRODUCT_JOURNEY_CATALOG,
      domainRules: PRODUCT_DOMAIN_RULES,
      changedPaths: [changedPath],
    });
    assert.equal(
      selected.fallback,
      false,
      `${changedPath} is a known infrastructure path`,
    );
  }
});

const DIGEST = (seed) => `sha256:${seed.repeat(64).slice(0, 64)}`;

function revision(revisionId, proposalId, basis) {
  return {
    revisionId,
    proposalId,
    revisionNumber: 1,
    envelopeDigest: DIGEST(revisionId.slice(-1)),
    envelope: { revisionBasis: basis },
  };
}

function interpretation(id, proposalId) {
  return revision(id, proposalId, { kind: "interpretation" });
}

function humanDerived(
  id,
  proposalId,
  parent,
  { root = parent, titleEdit = false } = {},
) {
  return revision(id, proposalId, {
    kind: "human-derived",
    parentRevisionId: parent.revisionId,
    expectedParentEnvelopeDigest: parent.envelopeDigest,
    rootInterpretationRevisionId: root.revisionId,
    derivation: {
      kind: titleEdit ? "projection-only" : "scope-override",
      proposalPayloadChangedPaths: [
        titleEdit ? "/title" : "/disclosure/secret",
      ],
    },
    revisionActor: { kind: "human" },
  });
}

function proposal(proposalId, revisionId, title, secret, application) {
  return {
    proposalId,
    currentRevisionId: revisionId,
    status: "approved",
    payloadJson: { title, disclosure: { secret } },
    latestDecision: {
      decision: "approved",
      actorKind: "human",
      revisionId,
    },
    application,
  };
}

function appliedFixture() {
  const rootA = interpretation("rev-a1", "pa");
  const titleA = humanDerived("rev-a2", "pa", rootA, { titleEdit: true });
  const childA = humanDerived("rev-a3", "pa", titleA, { root: rootA });
  const rootB = interpretation("rev-b1", "pb");
  const childB = humanDerived("rev-b2", "pb", rootB);
  const bundle = {
    proposals: [
      proposal("pa", "rev-a3", REVISED_TITLE, false, {
        revisionId: "rev-a3",
        commitId: "c1",
        appliedEntityId: "e1",
      }),
      proposal("pb", "rev-b2", "鐘が鳴った", false, {
        revisionId: "rev-b2",
        commitId: "c2",
        appliedEntityId: "e2",
      }),
    ],
  };
  const state = {
    revisions: [rootA, titleA, childA, rootB, childB],
    events: [
      { id: "e1", title: REVISED_TITLE, secret: 0, reveal_scene_id: null },
      { id: "e2", title: "鐘が鳴った", secret: 0, reveal_scene_id: null },
    ],
    sceneLinks: [
      { sceneId: "scene-1", eventId: "e1" },
      { sceneId: "scene-1", eventId: "e2" },
    ],
    applications: bundle.proposals.map((row) => ({ ...row.application })),
    commits: ["c1", "c2"].map((id) => ({ id, status: "applied" })),
    journals: ["c1", "c2"].map((commitId) => ({ commitId })),
  };
  const context = {
    sceneId: "scene-1",
    titles: [REVISED_TITLE, "鐘が鳴った"],
    lineage: [
      {
        proposalId: "pa",
        rootRevisionId: "rev-a1",
        editedRevisionId: "rev-a2",
        childRevisionId: "rev-a3",
      },
      { proposalId: "pb", rootRevisionId: "rev-b1", childRevisionId: "rev-b2" },
    ],
  };
  return { bundle, state, context, rootA, titleA, childA };
}

test("the applied edited journey state passes only for a human-derived, secret-free revision with unmarked Events and no reveal scene", () => {
  const { bundle, state, context } = appliedFixture();
  assertEditedChronicleApplied(state, bundle, context);
});

test("applied state fails if the edited proposal was applied from a non-human-derived revision", () => {
  const { bundle, state, context } = appliedFixture();
  state.revisions.find(
    (row) => row.revisionId === "rev-a3",
  ).envelope.revisionBasis = { kind: "interpretation" };
  assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
});

test("applied state fails if the edited proposal's applied revision is still the root", () => {
  const { bundle, state, context } = appliedFixture();
  bundle.proposals[0].currentRevisionId = "rev-a1";
  bundle.proposals[0].latestDecision.revisionId = "rev-a1";
  bundle.proposals[0].application.revisionId = "rev-a1";
  state.applications[0].revisionId = "rev-a1";
  assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
});

test("applied state fails if the edited revision still carries secret", () => {
  const { bundle, state, context } = appliedFixture();
  bundle.proposals[0].payloadJson.disclosure.secret = true;
  assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
});

test("applied state fails if a created Event is marked secret or has a reveal scene", () => {
  for (const mutate of [
    (state) => (state.events[0].secret = 1),
    (state) => (state.events[0].reveal_scene_id = "scene-1"),
  ]) {
    const { bundle, state, context } = appliedFixture();
    mutate(state);
    assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
  }
});

test("applied state fails if Events are missing or duplicated", () => {
  for (const mutate of [
    (state) => state.events.pop(),
    (state) =>
      state.events.push({
        id: "e3",
        title: "門が開いた",
        secret: 0,
        reveal_scene_id: null,
      }),
  ]) {
    const { bundle, state, context } = appliedFixture();
    mutate(state);
    assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
  }
});

test("applied state fails if the other proposal loses its root lineage", () => {
  const { bundle, state, context } = appliedFixture();
  state.revisions.find(
    (row) => row.revisionId === "rev-b1",
  ).envelope.revisionBasis = { kind: "human-derived" };
  assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
});

test("applied state fails if the Decision is not a human approval of the applied revision", () => {
  const { bundle, state, context } = appliedFixture();
  bundle.proposals[0].latestDecision.revisionId = "rev-a1";
  assert.throws(() => assertEditedChronicleApplied(state, bundle, context));
});

test("lineage requires the child to name its root revision and digest", () => {
  const { rootA, titleA, childA } = appliedFixture();
  assertHumanDerivedLineage(rootA, titleA, { titleEdit: true });
  assertHumanDerivedLineage(titleA, childA, { root: rootA });
  for (const mutate of [
    (child) => (child.envelope.revisionBasis.parentRevisionId = "other"),
    (child) =>
      (child.envelope.revisionBasis.expectedParentEnvelopeDigest = DIGEST("f")),
    (child) =>
      (child.envelope.revisionBasis.derivation.proposalPayloadChangedPaths = [
        "/title",
      ]),
    (child) => (child.envelope.revisionBasis.revisionActor.kind = "ai"),
    (child) => (child.envelope.revisionBasis.derivation.kind = "title-edit"),
    (child) => (child.envelope.revisionBasis.kind = "interpretation"),
  ]) {
    const child = globalThis.structuredClone(childA);
    mutate(child);
    assert.throws(() =>
      assertHumanDerivedLineage(titleA, child, { root: rootA }),
    );
  }
});

test("the edited child must differ from its parent only in title and start unreviewed", () => {
  const parent = {
    proposalId: "pa",
    currentRevisionId: "rev-a1",
    payloadJson: { title: "門が開いた", disclosure: { secret: true } },
  };
  const child = {
    proposalId: "pa",
    currentRevisionId: "rev-a2",
    status: "unreviewed",
    latestDecision: null,
    payloadJson: { title: REVISED_TITLE, disclosure: { secret: true } },
  };
  assertEditedChild(parent, child);
  for (const mutate of [
    (row) => (row.currentRevisionId = "rev-a1"),
    (row) => (row.payloadJson.disclosure.secret = false),
    (row) => (row.payloadJson.title = "別の題"),
    (row) => (row.status = "approved"),
    (row) => (row.latestDecision = { decision: "approved" }),
  ]) {
    const changed = globalThis.structuredClone(child);
    mutate(changed);
    assert.throws(() => assertEditedChild(parent, changed));
  }
});

function reviewFakes({ title = "門が開いた", enabled = true }) {
  const calls = { clicks: [], testIds: [], waits: [] };
  const input = {
    inputValue: async () => title,
    fill: async (value) => calls.clicks.push(value),
    blur: async () => calls.clicks.push("blur"),
  };
  const card = {
    getByRole: () => ({
      first: () => ({ click: async () => calls.clicks.push("card") }),
    }),
    getByText: (value, options) => {
      assert.equal(value, REVISED_TITLE);
      assert.deepEqual(options, { exact: true });
      return { waitFor: async () => calls.clicks.push("visible") };
    },
  };
  const button = {
    waitFor: async () => {},
    isEnabled: async () => enabled,
    click: async () => calls.clicks.push("apply"),
  };
  const dialog = {
    getByTestId: (id) => {
      calls.testIds.push(id);
      return id === "chronicle-proposal-title-input" ? input : card;
    },
    getByRole: (role, options) => {
      assert.equal(role, "button");
      assert.deepEqual(options, {
        name: "承認済みをまとめて年表に入れる",
        exact: true,
      });
      return button;
    },
  };
  const harness = {
    waitUntil: async (predicate, label, timeout) => {
      calls.waits.push({ label, timeout });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await predicate();
        if (outcome) return outcome;
      }
      throw new Error(`timeout: ${label}`);
    },
  };
  return { calls, dialog, harness };
}

const editParent = {
  proposalId: "pa",
  currentRevisionId: "rev-a1",
  payloadJson: { title: "門が開いた", disclosure: { secret: true } },
};
const editChild = {
  proposalId: "pa",
  currentRevisionId: "rev-a2",
  status: "unreviewed",
  latestDecision: null,
  payloadJson: { title: REVISED_TITLE, disclosure: { secret: true } },
};

test("the edit step selects the exact proposal, saves its title on blur and waits for the card", async () => {
  const { calls, dialog, harness } = reviewFakes({});
  const child = await editProposalTitleInReview({
    harness,
    dialog,
    parent: editParent,
    readBundle: async () => ({ proposals: [editChild] }),
  });
  assert.equal(child, editChild);
  assert.deepEqual(calls.clicks, ["card", REVISED_TITLE, "blur", "visible"]);
  assert.deepEqual(calls.testIds, [
    "chronicle-proposal-card-pa",
    "chronicle-proposal-title-input",
  ]);
});

test("the edit step fails if the input has the wrong initial title or no title revision appears", async () => {
  const wrongTitle = reviewFakes({ title: "別の提案" });
  await assert.rejects(
    editProposalTitleInReview({
      harness: wrongTitle.harness,
      dialog: wrongTitle.dialog,
      parent: editParent,
      readBundle: async () => ({ proposals: [editChild] }),
    }),
  );
  assert.deepEqual(wrongTitle.calls.clicks, ["card"]);
  const noChild = reviewFakes({});
  await assert.rejects(
    editProposalTitleInReview({
      harness: noChild.harness,
      dialog: noChild.dialog,
      parent: editParent,
      readBundle: async () => ({ proposals: [editParent] }),
    }),
    /timeout/,
  );
});

test("a disabled apply button fails the journey and is never clicked", async () => {
  const disabled = reviewFakes({ enabled: false });
  await assert.rejects(
    clickEnabledApplyButton({
      harness: disabled.harness,
      dialog: disabled.dialog,
    }),
    /timeout/,
  );
  assert.deepEqual(disabled.calls.clicks, []);
  const enabled = reviewFakes({ enabled: true });
  await clickEnabledApplyButton({
    harness: enabled.harness,
    dialog: enabled.dialog,
  });
  assert.deepEqual(enabled.calls.clicks, ["apply"]);
});

// ---- bulk approval (BAO/1) ----

const gateProposal = (overrides = {}) => ({
  proposalId: "pa",
  payloadJson: { title: "門が開いた", disclosure: { secret: true } },
  bulkApproval: { eligible: false, reasons: ["r3-significance"] },
  ...overrides,
});
const bellProposal = (overrides = {}) => ({
  proposalId: "pb",
  payloadJson: { title: "鐘が鳴った", disclosure: { secret: true } },
  bulkApproval: { eligible: true, reasons: [] },
  ...overrides,
});
const JUDGEMENT_TITLES = {
  eligibleTitle: "鐘が鳴った",
  ineligibleTitle: "門が開いた",
};

test("the bulk approval judgement passes only for one target with no reason and one r3-significance exclusion", () => {
  assertBulkApprovalJudgement(
    [gateProposal(), bellProposal()],
    JUDGEMENT_TITLES,
  );
  for (const proposals of [
    [gateProposal(), bellProposal({ bulkApproval: undefined })],
    [
      gateProposal(),
      bellProposal({
        bulkApproval: { eligible: false, reasons: ["approved"] },
      }),
    ],
    [
      gateProposal({ bulkApproval: { eligible: true, reasons: [] } }),
      bellProposal(),
    ],
    [
      gateProposal({
        bulkApproval: {
          eligible: false,
          reasons: ["r3-significance", "r4-actuality"],
        },
      }),
      bellProposal(),
    ],
    [gateProposal()],
  ]) {
    assert.throws(() =>
      assertBulkApprovalJudgement(proposals, JUDGEMENT_TITLES),
    );
  }
});

test("no bulk approval target may remain after the press", () => {
  assertNoBulkApprovalTargets([
    gateProposal(),
    bellProposal({ bulkApproval: { eligible: false, reasons: ["approved"] } }),
  ]);
  assert.throws(() =>
    assertNoBulkApprovalTargets([gateProposal(), bellProposal()]),
  );
  assert.throws(() =>
    assertNoBulkApprovalTargets([gateProposal({ bulkApproval: undefined })]),
  );
});

const bulkParent = {
  proposalId: "pb",
  currentRevisionId: "rev-b1",
  payloadJson: { title: "鐘が鳴った", disclosure: { secret: true } },
};
const bulkChild = {
  proposalId: "pb",
  currentRevisionId: "rev-b2",
  status: "approved",
  latestDecision: {
    decision: "approved",
    actorKind: "human",
    revisionId: "rev-b2",
  },
  payloadJson: { title: "鐘が鳴った", disclosure: { secret: false } },
  application: { revisionId: "rev-b2" },
};

test("the bulk-approved child differs from its parent only in secret and carries the approval of that revision", () => {
  assertBulkApprovedChild(bulkParent, bulkChild);
  for (const mutate of [
    (row) => (row.currentRevisionId = "rev-b1"),
    (row) => (row.payloadJson.disclosure.secret = true),
    (row) => (row.payloadJson.title = "別の題"),
    (row) => (row.status = "unreviewed"),
    (row) => (row.latestDecision = null),
    (row) => (row.latestDecision.revisionId = "rev-b1"),
    (row) => (row.latestDecision.actorKind = "ai"),
    (row) => (row.latestDecision.decision = "rejected"),
    (row) => (row.application = { revisionId: "rev-b1" }),
    (row) => (row.application = null),
  ]) {
    const changed = globalThis.structuredClone(bulkChild);
    mutate(changed);
    assert.throws(() => assertBulkApprovedChild(bulkParent, changed));
  }
});

test("a proposal outside the bulk approval must not change", () => {
  const before = {
    proposalId: "pa",
    currentRevisionId: "rev-a1",
    status: "unreviewed",
    latestDecision: null,
    payloadJson: { title: "門が開いた", disclosure: { secret: true } },
  };
  assertBulkApprovalLeftUntouched(before, globalThis.structuredClone(before));
  for (const mutate of [
    (row) => (row.currentRevisionId = "rev-a2"),
    (row) => (row.status = "approved"),
    (row) => (row.latestDecision = { decision: "approved" }),
    (row) => (row.payloadJson.disclosure.secret = false),
    (row) => (row.application = { revisionId: "rev-a1" }),
  ]) {
    const changed = globalThis.structuredClone(before);
    mutate(changed);
    assert.throws(() => assertBulkApprovalLeftUntouched(before, changed));
  }
});

test("every approval carries the author actor and the authority of its own revision", () => {
  const proposals = [
    { proposalId: "pa", currentRevisionId: "rev-a2" },
    { proposalId: "pb", currentRevisionId: "rev-b2" },
  ];
  const decision = (proposalId, revisionId) => ({
    proposalId,
    revisionId,
    decision: "approved",
    actorKind: "human",
    actorId: "electron:human-review",
    authorityScope: `project/p1/proposal/${proposalId}/revision/${revisionId}`,
  });
  const good = [decision("pa", "rev-a2"), decision("pb", "rev-b2")];
  assertSameApprovalActor(good, { projectId: "p1", proposals });
  for (const mutate of [
    (rows) => (rows[1].actorId = "bulk-approve"),
    (rows) => (rows[1].actorKind = "system"),
    (rows) => (rows[1].authorityScope = "project/p1/bulk"),
    (rows) => (rows[1].revisionId = "rev-b1"),
    (rows) => rows.push(decision("pb", "rev-b2")),
    (rows) => rows.pop(),
  ]) {
    const rows = globalThis.structuredClone(good);
    mutate(rows);
    assert.throws(() =>
      assertSameApprovalActor(rows, { projectId: "p1", proposals }),
    );
  }
});

test("the button label count and the result line are read strictly", () => {
  assert.equal(
    bulkApproveCountFromLabel("見せる理由の無い提案をまとめて承認 (1)"),
    1,
  );
  assert.equal(
    bulkApproveCountFromLabel("見せる理由の無い提案をまとめて承認"),
    0,
  );
  const text = "1 件を承認しました。 個別に決める提案が 1 件残っています。";
  assertBulkApproveResultText(text, { approved: 1, remaining: 1 });
  for (const bad of [
    "0 件を承認しました。 個別に決める提案が 1 件残っています。",
    "1 件を承認しました。 個別に決める提案が 0 件残っています。",
    "1 件を承認しました。 1 件は飛ばしました（編集済み）。 個別に決める提案が 1 件残っています。",
    "1 件を承認しました。",
    "1 件を承認しました。 個別に決める提案が 1 件残っています。 途中で止まりました（終了または workspace の切り替え）。",
  ]) {
    assert.throws(() =>
      assertBulkApproveResultText(bad, { approved: 1, remaining: 1 }),
    );
  }
});

function bulkButtonFakes({ enabled = true, label, result = "" }) {
  const calls = { clicks: [], testIds: [] };
  const state = { enabled, label };
  const button = {
    waitFor: async () => {},
    isEnabled: async () => state.enabled,
    textContent: async () => state.label,
    click: async () => {
      calls.clicks.push("bulk");
      state.enabled = false;
      state.label = "見せる理由の無い提案をまとめて承認";
    },
  };
  const note = {
    waitFor: async () => {},
    textContent: async () => result,
  };
  const dialog = {
    getByTestId: (id) => {
      calls.testIds.push(id);
      if (id === BULK_APPROVE_BUTTON_TESTID) return button;
      if (id === BULK_APPROVE_RESULT_TESTID) return note;
      throw new Error(`unexpected testid ${id}`);
    },
  };
  const harness = {
    waitUntil: async (predicate, label) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (await predicate()) return true;
      }
      throw new Error(`timeout: ${label}`);
    },
  };
  return { calls, dialog, harness, state };
}

test("a disabled bulk approve button fails the journey and is never clicked", async () => {
  const fake = bulkButtonFakes({
    enabled: false,
    label: "見せる理由の無い提案をまとめて承認",
  });
  await assert.rejects(
    clickEnabledBulkApproveButton({
      harness: fake.harness,
      dialog: fake.dialog,
      expectedCount: 1,
    }),
    /timeout/,
  );
  assert.deepEqual(fake.calls.clicks, []);
});

test("a bulk approve count other than the expected one fails before the click", async () => {
  for (const label of [
    "見せる理由の無い提案をまとめて承認 (2)",
    "見せる理由の無い提案をまとめて承認 (0)",
    "見せる理由の無い提案をまとめて承認",
  ]) {
    const fake = bulkButtonFakes({ label });
    await assert.rejects(
      clickEnabledBulkApproveButton({
        harness: fake.harness,
        dialog: fake.dialog,
        expectedCount: 1,
      }),
    );
    assert.deepEqual(fake.calls.clicks, []);
  }
});

test("the bulk approve step presses once and returns the result line", async () => {
  const fake = bulkButtonFakes({
    label: "見せる理由の無い提案をまとめて承認 (1)",
    result: " 1 件を承認しました。 ",
  });
  const text = await clickEnabledBulkApproveButton({
    harness: fake.harness,
    dialog: fake.dialog,
    expectedCount: 1,
  });
  assert.equal(text, "1 件を承認しました。");
  assert.deepEqual(fake.calls.clicks, ["bulk"]);
});

test("after the press the bulk approve button must be disabled with no target", async () => {
  const idle = bulkButtonFakes({
    enabled: false,
    label: "見せる理由の無い提案をまとめて承認",
  });
  await assertBulkApproveButtonIdle({
    harness: idle.harness,
    dialog: idle.dialog,
  });
  for (const fake of [
    bulkButtonFakes({
      enabled: true,
      label: "見せる理由の無い提案をまとめて承認 (1)",
    }),
    bulkButtonFakes({
      enabled: false,
      label: "見せる理由の無い提案をまとめて承認 (1)",
    }),
    bulkButtonFakes({
      enabled: true,
      label: "見せる理由の無い提案をまとめて承認",
    }),
  ]) {
    await assert.rejects(
      assertBulkApproveButtonIdle({
        harness: fake.harness,
        dialog: fake.dialog,
      }),
      /timeout/,
    );
  }
});

test("applied state fails if the bulk-approved proposal was applied from a non-derived or secret revision", () => {
  for (const mutate of [
    ({ state }) =>
      (state.revisions.find(
        (row) => row.revisionId === "rev-b2",
      ).envelope.revisionBasis = { kind: "interpretation" }),
    ({ bundle }) => (bundle.proposals[1].payloadJson.disclosure.secret = true),
    ({ bundle, state }) => {
      bundle.proposals[1].currentRevisionId = "rev-b1";
      bundle.proposals[1].latestDecision.revisionId = "rev-b1";
      bundle.proposals[1].application.revisionId = "rev-b1";
      state.applications[1].revisionId = "rev-b1";
    },
    ({ state }) =>
      (state.revisions.find(
        (row) => row.revisionId === "rev-b2",
      ).envelope.revisionBasis.derivation.proposalPayloadChangedPaths = [
        "/disclosure/secret",
        "/title",
      ]),
    ({ state }) =>
      (state.revisions.find(
        (row) => row.revisionId === "rev-b2",
      ).envelope.revisionBasis.revisionActor.kind = "ai"),
  ]) {
    const fixtureState = appliedFixture();
    mutate(fixtureState);
    assert.throws(() =>
      assertEditedChronicleApplied(
        fixtureState.state,
        fixtureState.bundle,
        fixtureState.context,
      ),
    );
  }
});

test("every applied proposal must have its expected lineage", () => {
  const { bundle, state, context } = appliedFixture();
  assert.throws(() =>
    assertEditedChronicleApplied(state, bundle, {
      ...context,
      lineage: context.lineage.slice(0, 1),
    }),
  );
});
