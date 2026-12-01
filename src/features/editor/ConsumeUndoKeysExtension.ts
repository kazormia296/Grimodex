import { Extension } from "@tiptap/core";

/**
 * 記録が空でも、編集欄の中の元に戻す・やり直しのキーはここで受け止める。
 *
 * 受け止めないキーは browser や OS の元に戻すに渡る。そちらの記録は文書全体で 1 つなので、
 * 分割の相手の欄で打った文を戻しうる。分割の相手の本文を受けた欄は記録が空になる
 * （document/historyReset）。記録がある時の undo／redo が先に動くよう、最後に回す。
 */
export const ConsumeUndoKeysExtension = Extension.create({
  name: "consumeUndoKeys",
  priority: 1,
  addKeyboardShortcuts() {
    const consume = () => true;
    // StarterKit の UndoRedo と同じキー。
    return {
      "Mod-z": consume,
      "Shift-Mod-z": consume,
      "Mod-y": consume,
      "Mod-я": consume,
      "Shift-Mod-я": consume,
    };
  },
});
