import { expect, it, vi } from "vitest";
import { sceneDoc, sceneHtml } from "@/lib/__fixtures__/sceneBodies";
import { treeNodes } from "@/db/schema";
import {
  buildConsistencyPayload,
  buildIntraPayload,
  buildMultiPayload,
} from "./consistencyPayloadBuilder";
import { buildIntentDriftPayload } from "./intentDriftPayloadBuilder";
import { buildMetaStructurePayload } from "./metaStructurePayloadBuilder";
import { buildPseudoCommentPayload } from "./pseudoCommentPayloadBuilder";
import { buildReviewPayload } from "./reviewPayloadBuilder";
import { buildTimelinePayload } from "./timelinePayloadBuilder";
import { buildTypoPayload } from "./typoPayloadBuilder";

const body = vi.fn(() => sceneDoc);
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => (table === treeNodes ? [{ content: body() }] : []),
      }),
    }),
  },
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      nodes: [
        { id: "s1", title: "題", nodeType: "scene", storyTimeOrder: "a0" },
      ],
    }),
  },
}));

it("doc JSON の校閲本文と入力ハッシュを保つ", async () => {
  const single = {
    typo: await buildTypoPayload("s1", "m"),
    consistency: await buildConsistencyPayload("p", "s1", "m"),
    intra: await buildIntraPayload("s1", "m"),
    review: await buildReviewPayload("s1", "m"),
    intent: await buildIntentDriftPayload("s1", "m", "意図"),
    comment: await buildPseudoCommentPayload("s1", "m", "読者", "感想"),
    structure: await buildMetaStructurePayload("s1", "m"),
  };
  const timeline = await buildTimelinePayload("project", null, "m");
  const multi = await buildMultiPayload("p", "project", null, "m", "review");
  const hashes: Record<string, string> = {};
  for (const [key, result] of Object.entries(single)) {
    expect(result.sceneText).toBe(
      key === "typo" || key === "comment" ? "前後\n" : "前後\n拍",
    );
    hashes[key] = result.inputHash;
  }
  for (const [key, result] of Object.entries({ timeline, multi })) {
    expect(result.scenes.map((s) => s.scene_text)).toEqual(["前後\n拍"]);
    hashes[key] = result.inputHash;
  }
  expect(hashes).toEqual({
    comment: "e31645658d426a6f56bd0832419767c77a03ab2fe5de6c29851a19ac9985e044",
    consistency:
      "f0e6bf739d22993ac1b50768ed1553e1ba75548eed72cd8c6ad5c2a0f0015734",
    intent: "071fcfabd80b4c90aa62f968a1b8713e111ddef325cdc46d081d0d61bc464dbc",
    intra: "177d9fd884b76c018611c4a519edf45075bddf9ba9d3221145d422bdb88e3af1",
    multi: "9d26732f8295e891bc99bcd37b49f785e099af627c80d1f60f7561c0eb138fde",
    review: "b01d07d39967cbce2b836dbf78ea20ac87173fd52083ce490759ad3822260cc3",
    structure:
      "c359cf5fa1b6587c1081ea2ffcb7723d1b4858fb076ba31a15d40c940254e60e",
    timeline:
      "1589ee7e123fe7dd942034d1c5a350fcd079a20931b030cd4862869184d4a24d",
    typo: "2022a57e732f0a70cb503131129cb7543f30119ea6b66fe2cb180a050b10d955",
  });
});

it("HTML の誤字検査には言及を含まない平文を渡す", async () => {
  body.mockReturnValueOnce(sceneHtml);
  expect((await buildTypoPayload("s1", "m")).sceneText).toBe("前後\n");
});
