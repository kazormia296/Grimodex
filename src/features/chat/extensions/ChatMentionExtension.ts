/**
 * Chat 用の @ メンション拡張。
 * 共通実装 (codex / SceneEditor / Beat と共有) をベースに、
 * 木の場面とノートは同じ kind で保存し、送信準備で種類を引き直す。
 */
import {
  createCodexMentionExtension,
  type CodexMentionPopupState,
  type MentionItem,
} from "@/features/codex/CodexMentionExtension";
import { isNoteHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { orderNodesInReadingOrder } from "@/features/tree/treeReadingOrder";
import { useTreeStore } from "@/features/tree/treeStore";

export type MentionPopupState = CodexMentionPopupState;
export type ChatMentionItem = MentionItem;

/**
 * scene サジェスト件数の上限。Chapter outline が増えすぎてもポップアップが
 * 縦長にならないようハードキャップ。codex 0 件のときに scene だけ並ぶ
 * ケースで体感が崩れないよう、codex の見た目と揃えて 50 件で十分。
 */
const SCENE_SUGGESTION_LIMIT = 50;
const NOTE_SUGGESTION_LIMIT = 20;

function buildSceneSuggestions(query: string): MentionItem[] {
  const { scenes, nodes } = useTreeStore.getState();
  const q = query.toLowerCase();
  const matches = ({ title }: { title: string }) =>
    !q || title.toLowerCase().includes(q);
  const items: MentionItem[] = scenes
    .filter(matches)
    .slice(0, SCENE_SUGGESTION_LIMIT)
    .map(({ id, title }) => ({
      kind: "scene",
      id,
      name: title,
      typeLabel: "scene",
    }));
  const limit = items.length + NOTE_SUGGESTION_LIMIT;
  for (const { node } of orderNodesInReadingOrder(nodes)) {
    if (node.nodeType !== "note" || isNoteHiddenFromAi(node) || !matches(node))
      continue;
    items.push({
      kind: "scene",
      id: node.id,
      name: node.title,
      typeLabel: "note",
    });
    if (items.length === limit) break;
  }
  return items;
}

export function createChatMentionExtension(
  setPopup: (state: CodexMentionPopupState | null) => void,
) {
  return createCodexMentionExtension(setPopup, {
    extraItems: buildSceneSuggestions,
  });
}
