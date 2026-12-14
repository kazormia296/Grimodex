import { registerQuiescenceParticipant } from "@/application/lifecycle/quiescenceParticipants";
import { setUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";

export function guardBeatDraft(id: string) {
  // 作品の復元は参加者だけを見る。参加者の列挙後にできた稿は旗で止める。
  const unregister = registerQuiescenceParticipant({
    id: `matrix-beat:${id}`,
    flush: () => Promise.reject(new Error("Unresolved beat draft")),
  });
  setUnresolvedMatrixBeatDrafts(true);
  return (remaining: number) => {
    unregister();
    setUnresolvedMatrixBeatDrafts(remaining > 0);
  };
}
