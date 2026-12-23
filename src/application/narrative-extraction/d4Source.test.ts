import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { buildD4SourceSnapshot, type D4SourceInput } from "./d4Source";

const first = {
  nodeId: "a",
  parentId: "folder",
  title: "第一場",
  content: "{}",
  sortOrder: "a",
  storyTimeOrder: null,
  orderIndex: 0,
  version: 4,
  updatedAt: "2026-12-01T00:00:00Z",
  sourceUri: null,
  unsettled: false,
  externalConflict: false,
};
const second = {
  ...first,
  nodeId: "b",
  parentId: "a",
  title: "第二場",
  content: JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
  }),
  sortOrder: "b",
  orderIndex: 1,
  version: 7,
  updatedAt: "2026-12-02T00:00:00Z",
  sourceUri: "external-root://example/b.md",
};
const input: D4SourceInput = {
  projectId: "project",
  language: "ja",
  snapshotId: "snapshot",
  createdAt: "2026-12-03T00:00:00Z",
  sceneIds: ["a", "b"],
  confirmedSceneIds: ["a", "b"],
  rows: [first, second],
};

async function snapshot(overrides: Partial<D4SourceInput> = {}) {
  const result = await buildD4SourceSnapshot({ ...input, ...overrides });
  if (!result.ok) throw new Error(result.reason);
  return result.snapshot;
}

describe("buildD4SourceSnapshot", () => {
  it("行の順と orderIndex によらず、指定した場面順で封印する", async () => {
    const original = await snapshot();
    const shuffled = await snapshot({
      rows: [
        { ...second, orderIndex: -3 },
        { ...first, orderIndex: 99 },
      ],
    });
    expect(shuffled.digest).toBe(original.digest);
    expect(shuffled.artifactDigest).toBe(original.artifactDigest);

    const reversed = await snapshot({
      sceneIds: ["b", "a"],
      confirmedSceneIds: ["b", "a"],
    });
    expect(reversed.documents).toMatchObject([
      { sourceKey: "project:scene:b", orderIndex: 0 },
      { sourceKey: "project:scene:a", orderIndex: 1 },
    ]);
    expect(reversed.digest).not.toBe(original.digest);
  });

  it.each([
    { confirmedSceneIds: ["b", "a"] },
    { confirmedSceneIds: ["a", "b", "c"] },
    { confirmedSceneIds: ["a"] },
  ])("再確認した並びが異なれば止める: $confirmedSceneIds", async (changes) => {
    expect(await buildD4SourceSnapshot({ ...input, ...changes })).toEqual({
      ok: false,
      reason: "changed",
    });
  });

  it.each([{ sceneIds: [] }, { sceneIds: ["a", "a"] }])(
    "空または重複のある並びを拒む: $sceneIds",
    async (changes) => {
      expect(await buildD4SourceSnapshot({ ...input, ...changes })).toEqual({
        ok: false,
        reason: "invalid-scope",
      });
    },
  );

  it("競合より先に不足行を場面順に報告する", async () => {
    const rows = [{ ...first, externalConflict: true }];
    expect(await buildD4SourceSnapshot({ ...input, rows })).toEqual({
      ok: false,
      reason: "missing-row",
      sceneId: "b",
    });
    expect(await buildD4SourceSnapshot({ ...input, rows: [] })).toEqual({
      ok: false,
      reason: "missing-row",
      sceneId: "a",
    });
  });

  it.each([
    { extra: { ...first, nodeId: "c" }, reason: "out-of-scope" },
    { extra: first, reason: "duplicate-row" },
  ])("不正な行を無視しない: $reason", async ({ extra, reason }) => {
    const rows = [first, second, extra];
    expect(await buildD4SourceSnapshot({ ...input, rows })).toMatchObject({
      ok: false,
      reason,
    });
  });

  it.each([
    {
      name: "並び違いと範囲外",
      changes: {
        confirmedSceneIds: ["b", "a"],
        rows: [first, second, { ...first, nodeId: "c" }],
      },
      expected: { ok: false, reason: "changed" },
    },
    {
      name: "範囲外と欠け",
      changes: { rows: [first, { ...first, nodeId: "c" }] },
      expected: { ok: false, reason: "out-of-scope", sceneId: "c" },
    },
    {
      name: "重複と欠け",
      changes: { rows: [first, first] },
      expected: { ok: false, reason: "duplicate-row", sceneId: "a" },
    },
  ])("失敗理由の優先順を保つ: $name", async ({ changes, expected }) => {
    expect(await buildD4SourceSnapshot({ ...input, ...changes })).toEqual(
      expected,
    );
  });

  it.each([
    {
      a: { unsettled: true },
      b: { unsettled: true },
      reason: "unsettled-edit",
      sceneId: "a",
    },
    {
      a: { externalConflict: true },
      b: { externalConflict: true },
      reason: "external-conflict",
      sceneId: "a",
    },
    {
      a: { unsettled: true },
      b: { externalConflict: true },
      reason: "external-conflict",
      sceneId: "b",
    },
  ])(
    "競合を未保存より優先し、場面順で返す: $reason / $sceneId",
    async ({ a, b, reason, sceneId }) => {
      const rows = [
        { ...second, ...b },
        { ...first, ...a },
      ];
      expect(await buildD4SourceSnapshot({ ...input, rows })).toEqual({
        ok: false,
        reason,
        sceneId,
      });
    },
  );

  it("壊れた JSON の診断を返す", async () => {
    const rows = [{ ...first, content: "{" }, second];
    expect(await buildD4SourceSnapshot({ ...input, rows })).toMatchObject({
      ok: false,
      reason: "snapshot-invalid",
      diagnostics: [
        {
          code: "SNAPSHOT_INVALID_PM_JSON",
          documentSourceKey: "project:scene:a",
        },
      ],
    });
  });

  it("空の場面も含め、範囲内の親参照と各場面の出所を保持する", async () => {
    const result = await snapshot({ rows: [second, first] });
    expect(result).toMatchObject({
      snapshotId: input.snapshotId,
      createdAt: input.createdAt,
      language: input.language,
      origin: { kind: "grimodex-project", projectId: input.projectId },
      omissions: [],
      documents: [
        {
          sourceKey: "project:scene:a",
          title: first.title,
          parentRef: null,
          orderIndex: 0,
          canonical: { text: "" },
          origin: {
            kind: "project-node",
            projectId: input.projectId,
            nodeId: "a",
            sourceVersion: first.version,
            sourceUpdatedAt: first.updatedAt,
            sourceUri: null,
          },
        },
        {
          sourceKey: "project:scene:b",
          title: second.title,
          parentRef: result.documents[0].ref,
          orderIndex: 1,
          canonical: { text: "本文" },
          origin: {
            kind: "project-node",
            projectId: input.projectId,
            nodeId: "b",
            sourceVersion: second.version,
            sourceUpdatedAt: second.updatedAt,
            sourceUri: second.sourceUri,
          },
        },
      ],
    });
  });

  it("封印関数と型だけを参照し、動的 import を持たない", () => {
    const source = readFileSync(resolve(__dirname, "d4Source.ts"), "utf8");
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    expect(imports.map(({ fileName }) => fileName).sort()).toEqual([
      "@/features/narrative-extraction/source/buildSnapshot",
      "@/features/narrative-extraction/source/types",
    ]);
    expect(source).not.toMatch(/\bimport\s*\(/u);
  });
});
