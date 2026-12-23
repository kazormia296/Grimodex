// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EvidenceResolutionContext } from "@/features/narrative-extraction/evidence/types";
import { serializeProseMirrorDocument } from "@/features/narrative-extraction/source/proseMirrorSerializer";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import type {
  NarrativeCorpusDocument,
  NarrativeSourceView,
} from "@/features/narrative-extraction/source/types";
import { resolveD4Candidates, resolveD4Citations } from "./d4Evidence";

function paragraph(text: string) {
  return { type: "paragraph", content: text ? [{ type: "text", text }] : [] };
}

function canonicalFromParagraphs(paragraphs: string[]) {
  const result = serializeProseMirrorDocument(
    JSON.stringify({ type: "doc", content: paragraphs.map(paragraph) }),
  );
  if (!result.ok)
    throw new Error(`Serialization failed: ${result.diagnostics}`);
  return result.canonical;
}

async function fixture(
  ...scenes: string[][]
): Promise<EvidenceResolutionContext> {
  const documents: NarrativeCorpusDocument[] = [];
  const sourceViews: NarrativeSourceView[] = [];
  for (const [orderIndex, paragraphs] of scenes.entries()) {
    const number = orderIndex + 1;
    const document: NarrativeCorpusDocument = {
      ref: `D${String(number).padStart(6, "0")}`,
      sourceKey: `project:scene:scene-${number}`,
      parentRef: null,
      title: `Scene ${number}`,
      orderIndex,
      canonical: canonicalFromParagraphs(paragraphs),
      contentDigest: `sha256:${"2".repeat(64)}`,
      documentDigest: `sha256:${"3".repeat(64)}`,
      artifactDigest: `sha256:${"5".repeat(64)}`,
      origin: {
        kind: "project-node",
        projectId: "project-a",
        nodeId: `scene-${number}`,
        sourceVersion: 7,
        sourceUpdatedAt: "2026-08-10T00:00:00.000Z",
        sourceUri: null,
      },
    };
    documents.push(document);
    sourceViews.push(
      await buildNarrativeSourceView({
        ref: `S${String(number).padStart(4, "0")}`,
        document,
        documentRange: { start: 0, end: document.canonical.text.length },
      }),
    );
  }
  let nextId = 1;
  return {
    snapshot: {
      schemaVersion: 1,
      id: "snapshot-a",
      snapshotId: "snapshot-a",
      createdAt: "2026-08-10T00:01:00.000Z",
      language: "ja",
      normalizerVersion: "gdx-canonical-text/1",
      origin: { kind: "grimodex-project", projectId: "project-a" },
      documents,
      omissions: [],
      digest: `sha256:${"1".repeat(64)}`,
      artifactDigest: `sha256:${"5".repeat(64)}`,
    },
    sourceViews,
    createAnchorId: () => `EA${nextId++}`,
  };
}

function cite(quote: string, sourceRef = "S0001") {
  return { sourceRef, quote };
}

describe("resolveD4Citations", () => {
  it("一意の引用を場面の文書と本文上の範囲に対応させる", async () => {
    const text = "序章。鐘が鳴った。終章。";
    const quote = "鐘が鳴った";
    const start = text.indexOf(quote);
    const result = await resolveD4Citations(
      [cite(quote)],
      await fixture([text]),
    );
    expect(result).toMatchObject({
      ok: true,
      anchors: [
        {
          documentRef: "D000001",
          canonicalRange: { start, end: start + quote.length },
        },
      ],
    });
  });

  it("二箇所にある引用の最初の一致を採らない", async () => {
    const ctx = await fixture(["東門が開いた朝。西門が開いた夜。"]);
    expect(await resolveD4Citations([cite("門が開いた")], ctx)).toStrictEqual({
      ok: false,
      failures: [{ index: 0, status: "ambiguous" }],
    });
  });

  it("前後の文脈を両方使って一箇所に絞る", async () => {
    const ctx = await fixture(["東門の夜。西門の朝。西門の夜。"]);
    const citation = { ...cite("門"), prefix: "西", suffix: "の夜" };
    expect(await resolveD4Citations([citation], ctx)).toMatchObject({
      ok: true,
      anchors: [
        {
          method: "exact-with-context",
          canonicalRange: { start: 11, end: 12 },
        },
      ],
    });
  });

  it("指定の Source View 外にしかない引用を別の場面で補わない", async () => {
    const ctx = await fixture(["朝。"], ["夜。"]);
    expect(await resolveD4Citations([cite("夜。")], ctx)).toStrictEqual({
      ok: false,
      failures: [{ index: 0, status: "not-found" }],
    });
    expect(
      await resolveD4Citations([cite("夜。", "S0002")], ctx),
    ).toMatchObject({
      ok: true,
      anchors: [{ documentRef: "D000002" }],
    });
  });

  it("一件でも失敗すると anchors を返さず、失敗を最後まで集める", async () => {
    const ctx = await fixture(["朝。夜。夜。"]);
    const result = await resolveD4Citations(
      [cite("朝"), cite("昼"), cite("朝。")],
      ctx,
    );
    expect(result).toStrictEqual({
      ok: false,
      failures: [{ index: 1, status: "not-found" }],
    });
    const multiple = await resolveD4Citations(
      [cite("昼"), cite("朝"), cite("夜")],
      ctx,
    );
    expect(multiple).toStrictEqual({
      ok: false,
      failures: [
        { index: 0, status: "not-found" },
        { index: 2, status: "ambiguous" },
      ],
    });
  });

  it("引用なしでは失敗する", async () => {
    expect(await resolveD4Citations([], await fixture(["朝。"]))).toStrictEqual(
      {
        ok: false,
        failures: [],
      },
    );
  });

  it("余分な範囲を一意の引用にも曖昧な引用にも使わない", async () => {
    const ctx = await fixture(["朝昼朝"]);
    const canonicalRange = { start: 0, end: 1 };
    const unique = { ...cite("昼"), canonicalRange };
    const repeated = { ...cite("朝"), canonicalRange };
    expect(await resolveD4Citations([unique], ctx)).toMatchObject({
      ok: true,
      anchors: [{ canonicalRange: { start: 1, end: 2 } }],
    });
    expect(await resolveD4Citations([repeated], ctx)).toStrictEqual({
      ok: false,
      failures: [{ index: 0, status: "ambiguous" }],
    });
  });

  it("段落間の合成区切りだけの引用は変換不能になる", async () => {
    const ctx = await fixture(["ab", "cd"]);
    expect(await resolveD4Citations([cite("\n")], ctx)).toStrictEqual({
      ok: false,
      failures: [
        { index: 0, status: "invalid", reason: "unmapped-projection" },
      ],
    });
  });

  it("代理対を割る Source View を拒否する", async () => {
    const ctx = await fixture(["😀A"]);
    const [view] = ctx.sourceViews;
    const split = {
      ...view,
      documentRange: { start: 1, end: view.text.length },
      text: view.text.slice(1),
    };
    const result = await resolveD4Citations([cite("A")], {
      ...ctx,
      sourceViews: [split],
    });
    expect(result).toStrictEqual({
      ok: false,
      failures: [
        { index: 0, status: "invalid", reason: "invalid-source-view" },
      ],
    });
  });

  it("未知の sourceRef を拒否する", async () => {
    const ctx = await fixture(["朝。"]);
    expect(await resolveD4Citations([cite("朝", "S9999")], ctx)).toStrictEqual({
      ok: false,
      failures: [{ index: 0, status: "invalid", reason: "unknown-source-ref" }],
    });
  });

  it("同じ引用を二回とも解決し、畳まない", async () => {
    const ctx = await fixture(["朝。"]);
    const citation = cite("朝");
    const canonicalRange = { start: 0, end: 1 };
    expect(await resolveD4Citations([citation, citation], ctx)).toMatchObject({
      ok: true,
      anchors: [
        { id: "EA1", canonicalRange },
        { id: "EA2", canonicalRange },
      ],
    });
  });

  it("一意でも prefix が合わなければ文脈を外して再試行しない", async () => {
    const ctx = await fixture(["東門。"]);
    const citation = { ...cite("門"), prefix: "西" };
    expect(await resolveD4Citations([citation], ctx)).toStrictEqual({
      ok: false,
      failures: [{ index: 0, status: "not-found" }],
    });
  });

  it("本文順と逆でも引用順に採番して返す", async () => {
    const ctx = await fixture(["朝。夜。"]);
    expect(
      await resolveD4Citations([cite("夜"), cite("朝")], ctx),
    ).toMatchObject({
      ok: true,
      anchors: [
        { id: "EA1", quote: "夜" },
        { id: "EA2", quote: "朝" },
      ],
    });
  });
});

describe("resolveD4Candidates", () => {
  it("引用の一部が解決できない候補だけを落とし、前後の候補を残す", async () => {
    const ctx = await fixture(["朝。夜。"]);
    const first = { name: "A", citations: [cite("夜")] };
    const mixed = { name: "B", citations: [cite("朝"), cite("昼")] };
    const last = { name: "C", citations: [cite("朝")] };
    expect(await resolveD4Candidates([first, mixed, last], ctx)).toMatchObject({
      status: "accepted",
      droppedCount: 1,
      accepted: [
        { candidate: first, anchors: [{ quote: "夜" }] },
        { candidate: last, anchors: [{ quote: "朝" }] },
      ],
    });
  });

  it("引用なしと全件未解決で全候補が落ちたことを区別する", async () => {
    const ctx = await fixture(["朝。"]);
    const candidates = [{ citations: [] }, { citations: [cite("昼")] }];
    expect(await resolveD4Candidates(candidates, ctx)).toStrictEqual({
      status: "all-dropped",
      droppedCount: 2,
      accepted: [],
    });
  });

  it("null や形の違う候補はその候補だけを落とし、件数に数える", async () => {
    const ctx = await fixture(["朝。"]);
    const valid = { citations: [cite("朝")] };
    const malformed = [
      null,
      undefined,
      3,
      "朝",
      {},
      { citations: null },
      { citations: "朝" },
      { citations: [null] },
    ];
    const candidates = [...malformed, valid] as unknown as (typeof valid)[];
    expect(await resolveD4Candidates(candidates, ctx)).toMatchObject({
      status: "accepted",
      droppedCount: malformed.length,
      accepted: [{ candidate: valid }],
    });
    expect(
      await resolveD4Candidates(candidates.slice(0, -1), ctx),
    ).toStrictEqual({
      status: "all-dropped",
      droppedCount: malformed.length,
      accepted: [],
    });
  });

  it("初めから候補なしなら失敗にしない", async () => {
    expect(
      await resolveD4Candidates([], await fixture(["朝。"])),
    ).toStrictEqual({
      status: "no-candidates",
      droppedCount: 0,
      accepted: [],
    });
  });

  it("根拠が二箇所必要なら同じ位置の二引用は足りず、別の位置なら採る", async () => {
    const ctx = await fixture(["朝。夜。"]);
    const repeated = { citations: [cite("朝"), cite("朝")] };
    const distinct = { citations: [cite("朝"), cite("夜")] };
    expect(
      await resolveD4Candidates([repeated, distinct], ctx, 2),
    ).toMatchObject({
      status: "accepted",
      droppedCount: 1,
      accepted: [
        { candidate: distinct, anchors: [{ quote: "朝" }, { quote: "夜" }] },
      ],
    });
  });

  it("別の Source View でも同じ文書上の同じ範囲は一箇所と数える", async () => {
    const ctx = await fixture(["朝。夜。"]);
    const view = await buildNarrativeSourceView({
      ref: "S0002",
      document: ctx.snapshot.documents[0],
      documentRange: { start: 2, end: 4 },
    });
    const candidate = { citations: [cite("夜"), cite("夜", "S0002")] };
    const result = await resolveD4Candidates(
      [candidate],
      {
        ...ctx,
        sourceViews: [...ctx.sourceViews, view],
      },
      2,
    );
    expect(result).toStrictEqual({
      status: "all-dropped",
      droppedCount: 1,
      accepted: [],
    });
  });

  it("別の文書なら同じオフセットでも二箇所と数える", async () => {
    const ctx = await fixture(["朝。"], ["朝。"]);
    const candidate = { citations: [cite("朝"), cite("朝", "S0002")] };
    expect(await resolveD4Candidates([candidate], ctx, 2)).toMatchObject({
      status: "accepted",
      droppedCount: 0,
      accepted: [
        {
          candidate,
          anchors: [{ documentRef: "D000001" }, { documentRef: "D000002" }],
        },
      ],
    });
  });

  it("同じ場面で範囲が重なる引用は一箇所と数え、anchors は畳まない", async () => {
    const ctx = await fixture(["朝。夜。"]);
    const overlapping = { citations: [cite("朝"), cite("朝。")] };
    expect(await resolveD4Candidates([overlapping], ctx, 2)).toStrictEqual({
      status: "all-dropped",
      droppedCount: 1,
      accepted: [],
    });
    expect(await resolveD4Candidates([overlapping], ctx, 1)).toMatchObject({
      status: "accepted",
      droppedCount: 0,
      accepted: [
        {
          candidate: overlapping,
          anchors: [
            { quote: "朝", canonicalRange: { start: 0, end: 1 } },
            { quote: "朝。", canonicalRange: { start: 0, end: 2 } },
          ],
        },
      ],
    });
  });

  it("隣り合う範囲（前の end と次の start が等しい）は別の場所と数える", async () => {
    const ctx = await fixture(["朝。夜。"]);
    const adjacent = { citations: [cite("朝。"), cite("夜。")] };
    expect(await resolveD4Candidates([adjacent], ctx, 2)).toMatchObject({
      status: "accepted",
      droppedCount: 0,
      accepted: [{ candidate: adjacent }],
    });
  });

  it("離れた範囲は別の場所と数える", async () => {
    const ctx = await fixture(["朝。昼。夜。"]);
    const separated = { citations: [cite("朝"), cite("夜")] };
    expect(await resolveD4Candidates([separated], ctx, 2)).toMatchObject({
      status: "accepted",
      droppedCount: 0,
      accepted: [{ candidate: separated }],
    });
  });

  it("鎖状に重なる三つの引用は一箇所と数え、入力の順に依らない", async () => {
    // 「朝昼」と「夜。」は隣り合うだけで重ならず、「昼夜」が両方に重なる。
    const ctx = await fixture(["朝昼夜。"]);
    const first = cite("朝昼");
    const middle = cite("昼夜");
    const last = cite("夜。");
    const orders = [
      [first, middle, last],
      [first, last, middle],
      [middle, first, last],
      [middle, last, first],
      [last, first, middle],
      [last, middle, first],
    ];
    for (const citations of orders) {
      expect(await resolveD4Candidates([{ citations }], ctx, 2)).toStrictEqual({
        status: "all-dropped",
        droppedCount: 1,
        accepted: [],
      });
    }
    expect(
      await resolveD4Candidates([{ citations: [first, last, middle] }], ctx, 1),
    ).toMatchObject({ status: "accepted", droppedCount: 0 });
  });
});
