import { describe, expect, it } from "vitest";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import { buildAgentApprovalTreePlanCard } from "./agentApprovalTreePlanCard.js";

const create = Object.freeze({
  op: "create",
  tempId: "tmp:folder",
  parentRef: null,
  nodeType: "folder",
  title: "新章",
});
const move = Object.freeze({
  op: "move",
  nodeId: "scene",
  newParentRef: null,
  pos: Object.freeze({}),
});
const rename = Object.freeze({
  op: "rename",
  nodeId: "scene",
  title: "改題",
});
const validOps = Object.freeze([create, move, rename] as const);
const sparseOps: unknown[] = [create, move];
sparseOps[3] = rename;
const nodes = Object.freeze(
  new Map<
    string,
    { readonly title: string | null; readonly parentId: string | null }
  >([
    ["scene", Object.freeze({ title: "旧題", parentId: "old-folder" })],
    ["old-folder", Object.freeze({ title: "旧章", parentId: null })],
    ["untitled", Object.freeze({ title: null, parentId: null })],
  ]),
);
const unsupported = { kind: "refused", reason: "input_unsupported" };
const tooLarge = { kind: "refused", reason: "request_too_large" };

function build(ops: unknown) {
  return buildAgentApprovalTreePlanCard({ ops, nodes });
}

describe("buildAgentApprovalTreePlanCard", () => {
  it("preserves mixed operation order and resolves forward references on frozen input", () => {
    const facts = Object.freeze({
      nodes,
      ops: Object.freeze([
        rename,
        Object.freeze({
          ...create,
          tempId: "tmp:note",
          nodeType: "note",
          title: "覚書",
          synopsis: null,
          parentRef: "tmp:folder",
          pos: Object.freeze({ afterRef: "tmp:child" }),
        }),
        Object.freeze({
          ...move,
          newParentRef: "unread-folder",
          pos: Object.freeze({ afterRef: "unread-sibling" }),
        }),
        Object.freeze({
          ...create,
          tempId: "tmp:child",
          nodeType: "scene",
          title: "新場面",
          synopsis: "あらすじ",
          parentRef: "tmp:folder",
          pos: Object.freeze({ afterRef: null }),
        }),
        create,
      ]),
    });
    const expected = {
      kind: "card",
      card: {
        layout: "tree",
        toolName: "apply_ai_tree_plan",
        changes: [
          {
            op: "rename",
            node: { id: "scene", label: "旧題" },
            titleBefore: "旧題",
            titleAfter: "改題",
          },
          {
            op: "create",
            tempId: "tmp:note",
            nodeType: "note",
            title: "覚書",
            synopsis: null,
            parent: { id: "tmp:folder", label: "新章" },
            position: {
              kind: "after",
              sibling: { id: "tmp:child", label: "新場面" },
            },
          },
          {
            op: "move",
            node: { id: "scene", label: "旧題" },
            fromParent: { id: "old-folder", label: "旧章" },
            toParent: { id: "unread-folder", label: null },
            position: {
              kind: "after",
              sibling: { id: "unread-sibling", label: null },
            },
          },
          {
            op: "create",
            tempId: "tmp:child",
            nodeType: "scene",
            title: "新場面",
            synopsis: "あらすじ",
            parent: { id: "tmp:folder", label: "新章" },
            position: { kind: "first" },
          },
          {
            op: "create",
            tempId: "tmp:folder",
            nodeType: "folder",
            title: "新章",
            synopsis: null,
            parent: null,
            position: { kind: "last" },
          },
        ],
      },
    };
    expect(buildAgentApprovalTreePlanCard(facts)).toEqual(expected);
    expect(buildAgentApprovalTreePlanCard(facts)).toEqual(expected);
    expect([...facts.nodes]).toEqual([
      ["scene", { title: "旧題", parentId: "old-folder" }],
      ["old-folder", { title: "旧章", parentId: null }],
      ["untitled", { title: null, parentId: null }],
    ]);
  });

  it("shows a move from the top with a null title and an empty position", () => {
    expect(build([{ ...move, nodeId: "untitled" }])).toEqual({
      kind: "card",
      card: {
        layout: "tree",
        toolName: "apply_ai_tree_plan",
        changes: [
          {
            op: "move",
            node: { id: "untitled", label: null },
            fromParent: null,
            toParent: null,
            position: { kind: "last" },
          },
        ],
      },
    });
  });

  it.each([
    ["non-array plan", { ...validOps }],
    ["empty plan", []],
    ["non-object op", [null, move, rename]],
    ["sparse array", sparseOps],
    ["duplicate temporary ID", [...validOps, create]],
    ["duplicate move", [...validOps, move]],
    ["duplicate rename", [...validOps, rename]],
  ] as const)("refuses a %s", (_name, ops) => {
    expect(build(validOps).kind).toBe("card");
    expect(build(ops)).toEqual(unsupported);
  });

  it.each([
    ["unknown op", 0, { op: "delete" }],
    ["empty temporary ID", 0, { tempId: "" }],
    ["temporary ID type", 0, { tempId: 123 }],
    ["temporary ID prefix", 0, { tempId: "folder" }],
    ["unknown node type", 0, { nodeType: "chapter" }],
    ["create title type", 0, { title: null }],
    ["synopsis type", 0, { synopsis: [] }],
    ["create parent type", 0, { parentRef: 123 }],
    ["missing create parent field", 0, { parentRef: undefined }],
    ["empty parent ID", 0, { parentRef: "" }],
    ["unknown temporary create parent", 0, { parentRef: "tmp:missing" }],
    ["null position", 0, { pos: null }],
    ["array position", 0, { pos: [] }],
    ["undefined position", 0, { pos: undefined }],
    ["sibling type", 0, { pos: { afterRef: false } }],
    ["undefined sibling", 0, { pos: { afterRef: undefined } }],
    ["empty sibling ID", 0, { pos: { afterRef: "" } }],
    ["unknown temporary sibling", 0, { pos: { afterRef: "tmp:missing" } }],
    ["move ID type", 1, { nodeId: null }],
    ["empty move ID", 1, { nodeId: "" }],
    ["missing move node", 1, { nodeId: "missing" }],
    ["temporary move node", 1, { nodeId: create.tempId }],
    ["move parent type", 1, { newParentRef: [] }],
    ["missing move parent field", 1, { newParentRef: undefined }],
    ["unknown temporary move parent", 1, { newParentRef: "tmp:missing" }],
    ["move into itself", 1, { newParentRef: move.nodeId }],
    ["rename ID type", 2, { nodeId: 123 }],
    ["empty rename ID", 2, { nodeId: "" }],
    ["missing rename node", 2, { nodeId: "missing" }],
    ["temporary rename node", 2, { nodeId: create.tempId }],
    ["missing current title", 2, { nodeId: "untitled" }],
    ["rename title type", 2, { title: false }],
  ] as const)("refuses an invalid %s", (_name, index, patch) => {
    expect(build(validOps).kind).toBe("card");
    const ops: unknown[] = [...validOps];
    ops[index] = { ...validOps[index], ...patch };
    expect(build(ops)).toEqual(unsupported);
  });

  it("refuses polluted objects and throwing getters", () => {
    const polluted = { ...create, ["__proto__"]: { title: "汚染" } };
    const inherited: unknown = Object.create(create);
    const throwing = {
      ...create,
      get title(): never {
        throw new Error("unreadable title");
      },
    };
    const throwingPosition = {
      ...move,
      pos: {
        get afterRef(): never {
          throw new Error("unreadable sibling");
        },
      },
    };
    const throwingIndex = Object.defineProperty([...validOps], 0, {
      get(): never {
        throw new Error("unreadable op");
      },
    });
    expect(build(validOps).kind).toBe("card");
    expect(build([polluted, move, rename])).toEqual(unsupported);
    expect(build([inherited, move, rename])).toEqual(unsupported);
    expect(build([throwing, move, rename])).toEqual(unsupported);
    expect(build([create, throwingPosition, rename])).toEqual(unsupported);
    expect(build(throwingIndex)).toEqual(unsupported);
  });

  it("accepts 2000 ops and refuses 2001 after checking the entire plan", () => {
    const ops = Array.from({ length: 2001 }, (_, i) => ({
      ...create,
      tempId: `tmp:${i}`,
    }));
    const atLimit = ops.slice(0, 2000);
    expect(build(atLimit).kind).toBe("card");
    expect(build(ops)).toEqual(tooLarge);
    expect(
      build([...atLimit, { ...ops[2000], parentRef: "tmp:missing" }]),
    ).toEqual(unsupported);
  });

  it("counts every displayed string in UTF-16 at the exact limit", () => {
    const labels = new Map([
      ["scene", { title: "場", parentId: "old-folder" }],
      ["old-folder", { title: "旧", parentId: null }],
      ["new-folder", { title: "先", parentId: null }],
      ["sibling", { title: "隣", parentId: "new-folder" }],
    ]);
    const createAtLimit = {
      ...create,
      title: "新",
      synopsis: "😀".repeat((AGENT_APPROVAL_CARD_MAX_CHARS - 10) / 2),
      parentRef: "new-folder",
      pos: { afterRef: "sibling" },
    };
    const moveAfterCreate = {
      ...move,
      newParentRef: "new-folder",
      pos: { afterRef: create.tempId },
    };
    const renameScene = { ...rename, title: "改" };
    const ops = [createAtLimit, moveAfterCreate, renameScene];
    expect(buildAgentApprovalTreePlanCard({ ops, nodes: labels }).kind).toBe(
      "card",
    );
    const overLimit = [
      { ...createAtLimit, synopsis: createAtLimit.synopsis + "追" },
      moveAfterCreate,
      renameScene,
    ];
    expect(
      buildAgentApprovalTreePlanCard({ ops: overLimit, nodes: labels }),
    ).toEqual(tooLarge);
    expect(
      buildAgentApprovalTreePlanCard({
        ops: [...overLimit, { ...create, tempId: "tmp:extra", nodeType: null }],
        nodes: labels,
      }),
    ).toEqual(unsupported);
  });
});
