/**
 * 詳細欄の読めない本文の守り。読めない本文は editor に当てず、読める本文が来るまで、
 * 呼び手は欄を読むだけにして、保存と写しを出さない。
 */
import { useCallback, useRef, useState } from "react";
import type { Editor, JSONContent } from "@tiptap/core";
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import type { DetailContent } from "./detailEditorExtensions";

export function useDetailContentGuard(
  instanceKey: string,
  load: () => DetailContent,
) {
  // 本文は editor を作る時に 1 回だけ読む（compact 欄は打鍵ごとに content が変わる）。
  const loadedRef = useRef<{ key: string; content: JSONContent | "" }>(null);
  const unreadableRef = useRef(false);
  const [, setRevision] = useState(0);
  if (loadedRef.current?.key !== instanceKey) {
    const loaded = load();
    loadedRef.current = {
      key: instanceKey,
      content: loaded.readable ? loaded.content : "",
    };
    unreadableRef.current = !loaded.readable;
  }

  /** 相手の写し・preview・再読込を editor に当てる。読めないものは当てない。 */
  const apply = useCallback((editor: Editor, next: DetailContent) => {
    if (unreadableRef.current === next.readable) {
      unreadableRef.current = !next.readable;
      setRevision((revision) => revision + 1);
    }
    if (!next.readable) return;
    // 利用者の編集ではないので、生成ブロックの「手で直した」の印を立てない。
    editor
      .chain()
      .setMeta(BEAT_STREAM_META, true)
      .setContent(next.content, { emitUpdate: false })
      .run();
  }, []);

  return {
    initialContent: loadedRef.current.content,
    unreadable: unreadableRef.current,
    /** onUpdate などが、描き直しを待たずに読む。 */
    unreadableRef,
    apply,
  };
}
