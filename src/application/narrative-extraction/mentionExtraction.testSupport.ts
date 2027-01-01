export function mention(label: string, kind?: string, id = "item-maple") {
  return { type: "mention", attrs: { id, label, kind } };
}

export function sceneBody(...paragraphs: unknown[][]): string {
  return JSON.stringify({
    type: "doc",
    content: paragraphs.map((parts) => ({
      type: "paragraph",
      content: parts.map((part) =>
        typeof part === "string" ? { type: "text", text: part } : part,
      ),
    })),
  });
}

export function observationReply(evidenceRef: string) {
  return JSON.stringify({
    observations: [
      {
        localId: "obs-1",
        evidenceRefs: [evidenceRef],
        assertion: { attribution: "narrator", narrativeFrame: "story-world" },
        payload: {
          predicate: "鐘が鳴る",
          actuality: "actual",
          participants: [],
          temporalExpressions: [],
          durationKind: "instant",
        },
      },
    ],
  });
}

export function extractionReply(prompt: string): string {
  const refs = Array.from(
    prompt.matchAll(/^- localId=([^;]+);/gmu),
    (m) => m[1],
  );
  if (refs.length) {
    return JSON.stringify({
      clusterRef: prompt.match(/^cluster-\d+$/mu)?.[0],
      resolution: "single-event",
      events: [
        {
          observationRefs: refs,
          titleSuggestion: "鐘の音",
          summary: "鐘が鳴る。",
          actuality: "actual",
          significance: "major",
        },
      ],
    });
  }
  const id = prompt.match(/"evidenceRef":"([^"]+)"/u)?.[1];
  if (!id) throw new Error("文の ID がありません");
  return observationReply(id);
}
