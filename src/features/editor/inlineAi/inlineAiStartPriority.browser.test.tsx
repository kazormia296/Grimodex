import { act, cleanup, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { loadLatestProposedProse } from "@/features/agent-writes/prose";
import {
  useProseStagingStore as store,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import { acquireReproposalPriority } from "@/features/agent-writes/reproposalPriority";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { useAgentProseStaging } from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";
import { useInlineAiStore } from "./inlineAiStore";

vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: vi.fn(),
}));

const proposal: PendingProseProposal = {
  sceneId: "scene-priority",
  stagingId: "proposal-priority",
  text: "白い鳥が飛び立った。",
  mode: "insert",
};
const scope = {
  sceneId: proposal.sceneId,
  documentKey: encodeDocumentKey(
    documentKeyForEditor("scene", proposal.sceneId),
  ),
  projectionKey: null,
  groupIndex: null,
};
const state = store.getState;
const load = vi.mocked(loadLatestProposedProse);

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

afterEach(() => {
  cleanup();
  state().reproposalHold?.release("left-scene");
  store.setState(store.getInitialState(), true);
  useInlineAiStore.getState().reset();
  load.mockReset();
});

it.each([
  { title: "保持の解除", otherNotice: false },
  { title: "別場面の通知と保持の解除", otherNotice: true },
])(
  "取得前に始めた再読は$title の後に一度表示される",
  async ({ otherNotice }) => {
    seedWritableProject();
    const editor = new Editor({ extensions: [StarterKit] });
    const shown: (string | null)[] = [];
    const stopWatching = useInlineAiStore.subscribe((next, previous) => {
      if (next.status === "diffShown" && previous.status !== "diffShown") {
        shown.push(next.stagingId);
      }
    });
    const reading = gate();
    const reply = gate();
    load.mockResolvedValueOnce(null).mockResolvedValueOnce(proposal);
    load.mockImplementationOnce(async () => {
      reading.release();
      await reply.promise;
      return proposal;
    });
    const { unmount } = renderHook(() => {
      const ai = useInlineAiDiff(editor);
      useAgentProseStaging(editor, proposal.sceneId, ai);
    });
    try {
      act(() => {
        const previous = acquireReproposalPriority(scope, proposal.stagingId);
        expect(previous).not.toBeNull();
        previous!.release("normal-save");
        state().requestResurface(proposal.sceneId);
      });
      await reading.promise;
      act(() => {
        if (otherNotice) state().requestResurface("other-scene");
        state().enqueue(proposal);
        const hold = acquireReproposalPriority(scope, proposal.stagingId);
        expect(hold).not.toBeNull();
        hold!.release("normal-save");
      });
      await act(async () => reply.release());
      expect(load).toHaveBeenCalledTimes(3);
      expect(shown).toEqual([proposal.stagingId]);
    } finally {
      unmount();
      reply.release();
      stopWatching();
      editor.destroy();
    }
  },
);
