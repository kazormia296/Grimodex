type EventReads = typeof import("../shared/agentEventReads.js");

/**
 * 出来事の詳細を AI に渡した後の状態から、Mastra の回を始める（ID と版を渡す）。
 * 詳細を渡す前の扱いは agentEventReads.pipeline.spec.ts で見る。
 */
export async function startWithReadEvents(
  original: () => Promise<EventReads>,
  readEvents: ReadonlyMap<string, number>,
): Promise<EventReads> {
  const actual = await original();
  return {
    ...actual,
    createAgentToolLoop: () => {
      const loop = actual.createAgentToolLoop();
      for (const [id, version] of readEvents) loop.noteWritten(id, version);
      return loop;
    },
  };
}
