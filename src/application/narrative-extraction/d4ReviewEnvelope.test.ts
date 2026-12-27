import { describe, expect, it } from "vitest";

import { buildD4ReviewEnvelope } from "./d4ReviewEnvelope";
import { resolveEvidenceReference } from "@/features/narrative-extraction/evidence/resolveEvidence";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import {
  digestStableJson,
  sha256Digest,
} from "@/features/narrative-extraction/source/digest";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";

const updatedAt = "2026-12-23T01:00:00Z";
const sceneText = "雨が降る。鍵を拾う。扉を開ける。風が吹く。";
type TestPmNode = {
  readonly type: string;
  readonly text?: string;
  readonly content?: readonly TestPmNode[];
};

async function makeSnapshot({
  text = sceneText,
  version = 7,
  firstNodeId = "z",
  secondContent,
}: {
  readonly text?: string;
  readonly version?: number;
  readonly firstNodeId?: string;
  readonly secondContent?: readonly TestPmNode[];
} = {}) {
  const result = await buildNarrativeCorpusSnapshot({
    snapshotId: "snapshot-1",
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "project-1" },
    createdAt: updatedAt,
    omissions: [],
    documents: ["遠くで鐘が鳴る。", text].map((body, index) => ({
      sourceKey: `scene-${index}`,
      parentSourceKey: null,
      title: `非公開の題${index}`,
      orderIndex: index,
      proseMirrorJson: JSON.stringify({
        type: "doc",
        content:
          secondContent && index === 1
            ? secondContent
            : [{ type: "paragraph", content: [{ type: "text", text: body }] }],
      }),
      origin: {
        kind: "project-node",
        projectId: "project-1",
        nodeId: index === 0 ? firstNodeId : "a",
        sourceVersion: index === 0 ? 3 : version,
        sourceUpdatedAt: updatedAt,
        sourceUri: null,
      },
    })),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.snapshot;
}

async function makeInput(firstNodeId?: string) {
  const snapshot = await makeSnapshot({ firstNodeId });
  const document = snapshot.documents[1]!;
  const view = await buildNarrativeSourceView({
    ref: "view-1",
    document,
    documentRange: { start: 0, end: document.canonical.text.length },
  });
  async function resolve(id: string, quote: string) {
    const result = await resolveEvidenceReference(
      { sourceRef: view.ref, quote },
      { snapshot, sourceViews: [view], createAnchorId: () => id },
    );
    if (result.status !== "resolved") throw new Error(result.status);
    return result.anchor;
  }
  return {
    runId: "run-1",
    taskId: "task-1",
    proposalSchemaId: "narrative.test",
    snapshot,
    anchors: [
      await resolve("ev-2", "扉を開ける。"),
      await resolve("ev-1", "鍵を拾う。"),
    ] as const,
  };
}

describe("buildD4ReviewEnvelope", () => {
  it("引用の有無によらず全場面の版だけを文書順に並べ、読み取りの鍵を重複させない", async () => {
    const envelope = await buildD4ReviewEnvelope(await makeInput());
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      runId: "run-1",
      taskId: "task-1",
      proposalSchemaId: "narrative.test",
      proposalSchemaVersion: "1",
      reconcilerId: "grimodex.extraction",
      reconcilerVersion: "1",
      changeKind: "add",
    });
    expect(envelope.sourceBasis).toStrictEqual([
      {
        sourceKind: "scene-body",
        sourceKey: "project:scene:z",
        revisionToken: `v3@${updatedAt}`,
      },
      {
        sourceKind: "scene-body",
        sourceKey: "project:scene:a",
        revisionToken: `v7@${updatedAt}`,
      },
    ]);
    const keys = envelope.readSet.map((entry) => entry.inputRef);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("根拠は入力順に、引用とその場面を指す6欄だけを含む", async () => {
    const input = await makeInput();
    const { evidenceSet } = await buildD4ReviewEnvelope(input);
    expect(evidenceSet).toStrictEqual(
      input.anchors.map((anchor) => ({
        evidenceRef: anchor.id,
        documentRef: anchor.documentRef,
        quote: anchor.quote,
        quoteDigest: anchor.quoteDigest,
        fromPos: anchor.canonicalRange.start,
        toPos: anchor.canonicalRange.end,
        sourceKey: "project:scene:a",
        revisionToken: `v7@${updatedAt}`,
      })),
    );
  });

  it("前後の文、引用していない場面の本文、場面の題を封筒に入れない", async () => {
    const input = await makeInput();
    expect(input.anchors[1].context.prefix).toContain("雨が降る。");
    expect(input.anchors[0].context.suffix).toContain("風が吹く。");
    const json = JSON.stringify(await buildD4ReviewEnvelope(input));
    for (const text of [
      "雨が降る。",
      "風が吹く。",
      "遠くで鐘が鳴る。",
      "非公開の題",
    ]) {
      expect(json).not.toContain(text);
    }
  });

  it("読み取った全場面の版を根拠と対応させ、readSet の digest を付ける", async () => {
    const { readSet, evidenceSet, readSetDigest } = await buildD4ReviewEnvelope(
      await makeInput(),
    );
    for (const entry of readSet) expect(entry.revisionToken).toBeTruthy();
    for (const evidence of evidenceSet) {
      expect(readSet).toContainEqual(
        expect.objectContaining({
          inputRef: evidence.sourceKey,
          revisionToken: evidence.revisionToken,
        }),
      );
    }
    expect(readSetDigest).toBe(await digestStableJson(readSet));
  });

  it("同じ根拠IDを拒否し、同じ箇所でも別IDなら両方残す", async () => {
    const input = await makeInput();
    const [first, second] = input.anchors;
    await expect(
      buildD4ReviewEnvelope({
        ...input,
        anchors: [first, { ...second, id: first.id }],
      }),
    ).rejects.toThrow(/duplicate proposal evidence ref/);
    const { evidenceSet } = await buildD4ReviewEnvelope({
      ...input,
      anchors: [first, { ...first, id: second.id }],
    });
    expect(evidenceSet.map((entry) => entry.evidenceRef)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it("同じ場面を指す文書を畳まずに拒否する", async () => {
    const input = await makeInput("a");
    await expect(buildD4ReviewEnvelope(input)).rejects.toThrow(
      /Duplicate source key/,
    );
  });

  it("根拠が空なら拒否する", async () => {
    const input = await makeInput();
    await expect(
      buildD4ReviewEnvelope({ ...input, anchors: [] }),
    ).rejects.toThrow(/without proposal evidence/);
  });

  it("段落・hardBreak をまたぐ引用は位置欄なしで受理する", async () => {
    const snapshot = await makeSnapshot({
      secondContent: [
        { type: "paragraph", content: [{ type: "text", text: "第一段" }] },
        { type: "paragraph", content: [{ type: "text", text: "第二段" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "hardBreak" },
            { type: "text", text: "後" },
          ],
        },
      ],
    });
    const document = snapshot.documents[1]!;
    const view = await buildNarrativeSourceView({
      ref: "view-cross-line",
      document,
      documentRange: { start: 0, end: document.canonical.text.length },
    });
    const anchors = [];
    for (const [id, quote] of [
      ["ev-paragraph", "一段\n第二"],
      ["ev-break", "前\n後"],
    ]) {
      const result = await resolveEvidenceReference(
        { sourceRef: view.ref, quote },
        { snapshot, sourceViews: [view], createAnchorId: () => id },
      );
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") return;
      anchors.push(result.anchor);
    }
    const envelope = await buildD4ReviewEnvelope({
      runId: "run-1",
      taskId: "task-1",
      proposalSchemaId: "narrative.test",
      snapshot,
      anchors,
    });
    expect(envelope.evidenceSet).toHaveLength(2);
    for (const evidence of envelope.evidenceSet) {
      expect(evidence).not.toHaveProperty("fromPos");
      expect(evidence).not.toHaveProperty("toPos");
    }
  });

  it("引用の digest が違えば拒否する", async () => {
    const input = await makeInput();
    const [first, second] = input.anchors;
    await expect(
      buildD4ReviewEnvelope({
        ...input,
        anchors: [{ ...first, quoteDigest: second.quoteDigest }],
      }),
    ).rejects.toThrow(/quote digest mismatch/);
  });

  it("本文を変更した snapshot には以前の根拠を使えない", async () => {
    const input = await makeInput();
    const snapshot = await makeSnapshot({ text: `${sceneText}夜が明ける。` });
    await expect(
      buildD4ReviewEnvelope({ ...input, snapshot }),
    ).rejects.toThrow();
  });

  it("本文と snapshot digest が同じでも場面の版が変われば拒否する", async () => {
    const input = await makeInput();
    const snapshot = await makeSnapshot({ version: 8 });
    expect(snapshot.digest).toBe(input.snapshot.digest);
    await expect(
      buildD4ReviewEnvelope({ ...input, snapshot }),
    ).rejects.toThrow();
  });

  it.each([
    "documentRef",
    "contentDigest",
    "snapshotDigest",
    "documentArtifactDigest",
  ])("一つでも %s が不一致なら封筒全体を拒否する", async (field) => {
    const input = await makeInput();
    const [first, second] = input.anchors;
    const invalid = { ...second, [field]: await sha256Digest("mismatch") };
    await expect(
      buildD4ReviewEnvelope({ ...input, anchors: [first, invalid] }),
    ).rejects.toThrow();
  });

  it("展開IDと推論IDが同じでも違っても出力に影響しない", async () => {
    const input = await makeInput();
    const withIds = (inferenceId: string) =>
      input.anchors.map((anchor) => ({
        ...anchor,
        developmentId: "private-development",
        inferenceId,
      }));
    const same = await buildD4ReviewEnvelope({
      ...input,
      anchors: withIds("private-development"),
    });
    const different = await buildD4ReviewEnvelope({
      ...input,
      anchors: withIds("private-inference"),
    });
    expect(different).toStrictEqual(same);
    expect(JSON.stringify(different)).not.toContain("private-development");
    expect(JSON.stringify(different)).not.toContain("private-inference");
  });

  it("正しい digest があっても本文にない引用を拒否する", async () => {
    const input = await makeInput();
    const quote = "存在しない文。";
    const invalid = {
      ...input.anchors[0],
      quote,
      quoteDigest: await sha256Digest(quote),
    };
    await expect(
      buildD4ReviewEnvelope({ ...input, anchors: [invalid] }),
    ).rejects.toThrow();
  });

  it("本文中にある引用でも指定位置が違えば拒否する", async () => {
    const input = await makeInput();
    const [first, second] = input.anchors;
    const invalid = { ...first, canonicalRange: second.canonicalRange };
    await expect(
      buildD4ReviewEnvelope({ ...input, anchors: [invalid] }),
    ).rejects.toThrow();
  });

  it("readSet は場面ごとに scene-body の1件だけを持つ", async () => {
    const input = await makeInput();
    const { readSet } = await buildD4ReviewEnvelope(input);
    expect(readSet).toHaveLength(input.snapshot.documents.length);
    expect(readSet.map((entry) => entry.inputRef)).toEqual([
      "project:scene:z",
      "project:scene:a",
    ]);
    for (const entry of readSet) expect(entry.sourceKind).toBe("scene-body");
  });

  it("proposalSchemaId が空なら封筒を作らず固定の文で拒否する", async () => {
    const input = await makeInput();
    await expect(
      buildD4ReviewEnvelope({ ...input, proposalSchemaId: "" }),
    ).rejects.toThrow(/^D4 review envelope requires a proposal schema id$/);
  });

  it("stub の根拠IDを含む封筒を固定の文で拒否する", async () => {
    const input = await makeInput();
    const [first] = input.anchors;
    await expect(
      buildD4ReviewEnvelope({
        ...input,
        anchors: [{ ...first, id: "ev:stub" }],
      }),
    ).rejects.toThrow(/^D4 evidence must not use the stub placeholder id$/);
  });

  it.each([
    {
      name: "負の開始位置",
      select: (text: string) => ({
        start: -3,
        end: text.length,
        quote: text.slice(-3),
      }),
    },
    {
      name: "整数でない開始位置",
      select: (text: string) => ({
        start: 0.5,
        end: 3,
        quote: text.slice(0, 3),
      }),
    },
    {
      name: "本文の長さを超える終端",
      select: (text: string) => ({
        start: text.length - 3,
        end: text.length + 2,
        quote: text.slice(-3),
      }),
    },
    {
      name: "空の範囲",
      select: (text: string) => ({ start: 3, end: 3, quote: text.slice(3, 3) }),
    },
    {
      name: "逆向きの範囲",
      select: (text: string) => ({ start: 5, end: 3, quote: text.slice(5, 3) }),
    },
  ])("$name の引用は切り出す前に固定の文で拒否する", async ({ select }) => {
    const input = await makeInput();
    const [first] = input.anchors;
    const text = input.snapshot.documents[1]!.canonical.text;
    const { start, end, quote } = select(text);
    await expect(
      buildD4ReviewEnvelope({
        ...input,
        anchors: [
          {
            ...first,
            canonicalRange: { start, end },
            quote,
            quoteDigest: await sha256Digest(quote),
          },
        ],
      }),
    ).rejects.toThrow(/^D4 evidence canonical range is invalid$/);
  });
});
