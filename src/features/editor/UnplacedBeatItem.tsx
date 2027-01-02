import { useId, useRef, useState, useCallback, useLayoutEffect } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import { Plugin, Selection, TextSelection } from "@tiptap/pm/state";
import type { Fragment } from "@tiptap/pm/model";
import { GripVertical, MoreVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AnimatedDropdown } from "@/components/ui/animated-dropdown";
import {
  unplacedBeatEditRevision,
  useUnplacedBeatsStore,
} from "@/features/editor/beat/unplacedBeatsStore";
import { createUnplacedBeatExtensions } from "@/features/editor/beat/createUnplacedBeatExtensions";
import { placeBeatAtEnd } from "@/features/editor/beat/beatOperations";
import { isGridBeatMutationRunning } from "@/features/editor/beat/gridBeatMutationQueue";
import { generateBeatOnce } from "@/features/editor/beat/generateBeatOnce";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { BEAT_TYPES } from "@/features/editor/beat/beatTypes";
import type { CodexMentionPopupState } from "@/features/codex/CodexMentionExtension";
import type { Editor as TiptapEditor } from "@tiptap/core";
import { useLicenseEditableSync } from "@/features/license/useLicenseEditableSync";
import { blockUnplacedBeatEditing } from "./inlineAi/inlineAiPeerGuard";
import { resetEditorHistory } from "./editorDocumentLoad";
import { holdSceneVersionHandoff } from "./useEditorPaneSceneVersionHandoff";
import { getUnplacedBeatBasis } from "./beat/unplacedBeatBasis";
import { hasWrittenBeats } from "./sceneVersionHandoff";
import {
  installCompositionIdleListener,
  isEditorComposing,
} from "./pendingForeshadowRefresh";
import {
  isUnplacedBeatLoading,
  setBeatComposing,
  useUnplacedBeatLoading,
} from "./beat/unplacedBeatLoad";

/** 置き場に欄を合わせる transaction の印。利用者の編集ではないので、差し止めを通す。 */
const FOLLOW_STORE_META = "unplacedBeatFollowStore";

/**
 * 欄の外の編集（Grid の編集、分割表示の相手の欄の打鍵）と読込みに、欄の表示を合わせる。
 * 読込みでは、未保存の編集が無い時だけ直す（unplacedBeatsStore の followLoadedBeats）。
 * 打った文がある欄は、置き場の中身に合わせる編集の対象にしない（呼び手が除く）。
 *
 * - 置き場へは書き戻さない（emitUpdate: false）。
 * - undo の記録は切る（この欄の差し替えは、置き場の undo の履歴に載せない）。
 *   resetEditorHistory は plugin の状態を作り直す。この欄に保つべき状態は無い。
 * - 欄は段落 1 つ（createUnplacedBeatExtensions）。差し替えるのはその中身だけ。
 * - 変換中は呼ばない。欄の schema で照合した中身をそのまま使う。
 */
function followStoredContent(editor: TiptapEditor, next: Fragment) {
  const shown = editor.state.doc.firstChild;
  if (shown && !shown.content.eq(next)) {
    const tr = editor.state.tr
      .replaceWith(1, 1 + shown.content.size, next)
      .setMeta(FOLLOW_STORE_META, true)
      // 当てる中身の ai／unknown の印は、打鍵の引継ぎとして外させない。
      .setMeta("programmaticInsert", true)
      .setMeta("preventUpdate", true);
    // 打っていない欄は caret を先頭へ。末尾のままだと、文が @ で終わる時にこの面にも候補が開く。
    if (!editor.isFocused) tr.setSelection(Selection.atStart(tr.doc));
    else {
      // 居る欄は caret を保つ。変わった所より前はそのまま、後ろは長さの差だけずらす。
      const start = shown.content.findDiffStart(next) ?? 0;
      const end = shown.content.findDiffEnd(next) ?? { a: start, b: start };
      const overlap = Math.max(0, start - Math.min(end.a, end.b));
      const move = (pos: number) =>
        pos - 1 <= start
          ? pos
          : Math.max(pos, 1 + end.a + overlap) + end.b - end.a;
      const { anchor, head } = editor.state.selection;
      tr.setSelection(
        TextSelection.between(
          tr.doc.resolve(move(anchor)),
          tr.doc.resolve(move(head)),
        ),
      );
    }
    editor.view.dispatch(tr);
    resetEditorHistory(editor.view);
  }
}

/** 欄の schema で読めない中身（知らない node など）は欄に当てない（null）。 */
function readBeatDoc(editor: TiptapEditor, content: UnplacedBeat["content"]) {
  try {
    const doc = editor.schema.nodeFromJSON(toBeatDoc(content));
    doc.check();
    return doc;
  } catch {
    return null;
  }
}

/**
 * 置き場の content を欄の先頭の段落と比べる。same は同じ中身、insertsOnly は欄の中身を何も
 * 消さない（足すだけ）。読めない content はどちらでもない。
 */
function compareShown(editor: TiptapEditor, content: UnplacedBeat["content"]) {
  const next = readBeatDoc(editor, content)?.firstChild?.content;
  const shown = editor.state.doc.firstChild?.content;
  if (!next || !shown) return null;
  const start = shown.findDiffStart(next);
  if (start === null) return { next, same: true, insertsOnly: true };
  const end = shown.findDiffEnd(next);
  // 同じ字が続く所を消すと、前後の一致が重なって end.a <= start になる。短くならないことも見る。
  return {
    next,
    same: false,
    insertsOnly: next.size >= shown.size && !!end && end.a <= start,
  };
}

function toBeatDoc(content: UnplacedBeat["content"]) {
  return {
    type: "doc",
    content: [
      content?.length ? { type: "paragraph", content } : { type: "paragraph" },
    ],
  };
}

interface UnplacedBeatItemProps {
  sceneId: string;
  beat: UnplacedBeat;
  mainEditor: TiptapEditor | null;
  setMentionPopup: (state: CodexMentionPopupState | null) => void;
  locked?: boolean;
}

export function UnplacedBeatItem({
  sceneId,
  beat,
  mainEditor,
  setMentionPopup,
  locked = false,
}: UnplacedBeatItemProps) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const [typeMenuOpen, setTypeMenuOpen] = useState(false);
  const typeMenuRef = useRef<HTMLDivElement>(null);

  const updateBeat = useUnplacedBeatsStore((s) => s.updateBeat);
  const removeBeat = useUnplacedBeatsStore((s) => s.removeBeat);
  const addBeat = useUnplacedBeatsStore((s) => s.addBeat);

  // 欄が見た最後の編集の順番。これより後の編集にだけ追いつく。
  const seenRevisionRef = useRef(unplacedBeatEditRevision(beat.content));
  // 欄が最後に置き場へ書いた content。null は、欄に打った文が無い（打っていないか、打った文を
  // 消す追いつき方をした）。
  const writtenContentRef = useRef<UnplacedBeat["content"] | null>(null);
  // 打った文が読込みや巻き戻しで置き場から消え、欄にだけ残っている。欄の文を消す編集は受けない。
  const keepsOwnTextRef = useRef(false);
  // 今の変換で欄の文が変わったか。変わっていれば、確定の後は欄の文を残す。
  const typedInCompositionRef = useRef(false);
  // 変換中の印は欄ごとに付ける。別の欄が外れても、この欄の印は付いたままになる。
  const fieldId = useId();
  const followRef = useRef<(phase?: "end" | "idle") => void>(() => {});
  const settleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const resumeComposition = () => {
    clearTimeout(settleTimer.current);
    settleTimer.current = undefined;
    return false;
  };

  const handleUpdate = useCallback(
    ({
      editor: ed,
    }: {
      editor: {
        state: {
          doc: {
            firstChild: { content: { toJSON: () => unknown[] | null } } | null;
          };
        };
      };
    }) => {
      const firstChild = ed.state.doc.firstChild;
      // Fragment.toJSON() returns null when the fragment is empty; normalise to [].
      const content = firstChild ? (firstChild.content.toJSON() ?? []) : [];
      const written = content as UnplacedBeat["content"];
      writtenContentRef.current = written;
      keepsOwnTextRef.current = false;
      typedInCompositionRef.current = true;
      updateBeat(sceneId, beat.id, { content: written });
      seenRevisionRef.current = Math.max(
        seenRevisionRef.current,
        unplacedBeatEditRevision(written),
      );
    },
    [sceneId, beat.id, updateBeat],
  );

  const extensions = createUnplacedBeatExtensions(setMentionPopup);

  const editor = useEditor({
    extensions: [
      ...extensions,
      Extension.create({
        name: "unplacedBeatEditingLock",
        addProseMirrorPlugins: () => [
          new Plugin({
            filterTransaction: (tr) =>
              !tr.docChanged ||
              tr.getMeta(FOLLOW_STORE_META) === true ||
              !blockUnplacedBeatEditing(sceneId),
          }),
        ],
      }),
    ],
    content: toBeatDoc(beat.content),
    onUpdate: handleUpdate,
    editorProps: {
      handleDOMEvents: {
        compositionstart: () => {
          if (!settleTimer.current) typedInCompositionRef.current = false;
          setBeatComposing(sceneId, true, fieldId);
          return resumeComposition();
        },
        compositionupdate: resumeComposition,
        compositionend: () => {
          // 連続変換では、前の確定の timer を新しい確定で置き換える。
          clearTimeout(settleTimer.current);
          settleTimer.current = setTimeout(() => {
            settleTimer.current = undefined;
            followRef.current("end");
            setBeatComposing(sceneId, false, fieldId);
          }, 30);
          return false;
        },
      },
    },
  });

  useLayoutEffect(() => {
    followRef.current = (phase) => {
      if (!editor || editor.isDestroyed || settleTimer.current) return;
      const comparison = compareShown(editor, beat.content);
      if (phase === "end" && typedInCompositionRef.current && !comparison?.same)
        return handleUpdate({ editor });
      // 静止中は、欄の DOM で変換の終了を確認する。
      if (!comparison || (editor.view.composing && phase !== "idle")) return;
      const { next, same, insertsOnly } = comparison;
      const revision = unplacedBeatEditRevision(beat.content);
      if (revision <= seenRevisionRef.current) {
        // 自分の打鍵の戻り、読込み、巻き戻し。打った欄の文が置き場に無い間は残す。
        if (writtenContentRef.current) keepsOwnTextRef.current = !same;
        else if (!same) {
          const basis = getUnplacedBeatBasis(sceneId);
          if (basis && hasWrittenBeats(sceneId, basis.doc))
            followStoredContent(editor, next);
        }
        return;
      }
      if (keepsOwnTextRef.current && !insertsOnly) return;
      followStoredContent(editor, next);
      seenRevisionRef.current = revision;
      // 差し替えられなかった欄は、打った文を持ったまま。
      if (!editor.state.doc.firstChild?.content.eq(next)) return;
      keepsOwnTextRef.current = false;
      // 足すだけの追いつき方なら打った文は欄に残るので、控えも残す。
      if (!insertsOnly) writtenContentRef.current = null;
    };
    followRef.current();
  }, [editor, sceneId, beat.content, handleUpdate]);

  useLayoutEffect(() => {
    if (!editor) return;
    const remove = installCompositionIdleListener(editor, () => {
      if (editor.view.composing) followRef.current("idle");
    });
    return () => {
      clearTimeout(settleTimer.current);
      settleTimer.current = undefined;
      setBeatComposing(sceneId, false, fieldId);
      remove();
    };
  }, [sceneId, beat.id, editor, fieldId]);

  useLicenseEditableSync(editor, locked);

  // 欄の先頭の段落が置き場の中身と違う間は、通常の表示へ版を引き継がせない（次の保存が拒まれる）。
  // 変換中と確定の直後、打った文が置き場から消えた欄が当たる。引き継ぐと、
  // 欄が後で置き場へ書く文が版の検査を通り、Grid の分を消す。欄の schema で読めない中身
  // （欄に無い型など）は Grid が書いた分ではない（Grid は文字だけを書く）ので、打った文が残る時だけ止める。
  useLayoutEffect(
    () =>
      holdSceneVersionHandoff(sceneId, (forAi) => {
        if (!editor || editor.isDestroyed) return false;
        if (forAi && isEditorComposing(editor)) return true;
        const stored = useUnplacedBeatsStore
          .getState()
          .getBeats(sceneId)
          .find((item) => item.id === beat.id);
        if (!stored) return true;
        const comparison = compareShown(editor, stored.content);
        return comparison
          ? !comparison.same
          : !!forAi || keepsOwnTextRef.current;
      }),
    [sceneId, beat.id, editor],
  );

  const handlePlaceAtEnd = useCallback(() => {
    // Grid の保存中の仮の文を本文へ持ち出さない（失敗した時に戻せなくなる）。
    if (mainEditor && !isGridBeatMutationRunning(sceneId))
      placeBeatAtEnd(mainEditor, sceneId, beat);
    setMenuOpen(false);
  }, [mainEditor, sceneId, beat]);

  const placing = useRef(false);
  const handlePlaceAtEndAndGenerate = useCallback(async () => {
    setMenuOpen(false);
    // Grid の保存中は仮の文を本文へ持ち出さない（置く操作と同じ）。
    if (!mainEditor || placing.current || isGridBeatMutationRunning(sceneId))
      return;
    placing.current = true;
    try {
      await generateBeatOnce(mainEditor, beat, sceneId);
    } finally {
      placing.current = false;
    }
  }, [mainEditor, sceneId, beat]);

  const loading = useUnplacedBeatLoading(sceneId);
  const handleDuplicate = useCallback(() => {
    if (isUnplacedBeatLoading(sceneId)) return;
    addBeat(sceneId, { ...beat, id: crypto.randomUUID() });
    setMenuOpen(false);
  }, [addBeat, beat, sceneId]);

  const handleDelete = useCallback(() => {
    removeBeat(sceneId, beat.id);
    setMenuOpen(false);
  }, [removeBeat, sceneId, beat.id]);

  const {
    attributes,
    listeners,
    setNodeRef: setSortableRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: beat.id,
    data: { beat, sceneId },
    disabled: locked,
  });

  const sortableStyle: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <div
      ref={setSortableRef}
      style={sortableStyle}
      className={`group flex items-center gap-1 rounded px-1 py-0.5 hover:bg-muted/40 ${isDragging ? "opacity-50" : ""}`}
      data-beat-id={beat.id}
    >
      {/* Drag handle */}
      <button
        type="button"
        ref={setActivatorNodeRef}
        aria-label={t("editor.beat.unplacedDragHandle")}
        disabled={locked}
        className="inline-flex h-4 cursor-grab items-center justify-center rounded px-0.5 text-muted-foreground/40 opacity-0 hover:bg-muted hover:text-muted-foreground group-hover:opacity-100 active:cursor-grabbing"
        {...attributes}
        {...listeners}
      >
        <GripVertical className="h-2.5 w-2.5" />
      </button>

      {/* Beat type chip */}
      <div ref={typeMenuRef} className="relative flex-shrink-0">
        <button
          type="button"
          data-testid={`unplaced-beat-type-chip-${beat.id}`}
          data-beat-type={beat.beatType}
          disabled={locked}
          onClick={() => setTypeMenuOpen((v) => !v)}
          className="inline-flex h-4 items-center rounded bg-muted px-1 text-[10px] uppercase leading-none tracking-wide hover:bg-muted/80"
        >
          {t(`editor.beat.types.${beat.beatType}`, beat.beatType)}
        </button>
        <AnimatedDropdown
          open={!locked && typeMenuOpen}
          onClose={() => setTypeMenuOpen(false)}
          containerRef={typeMenuRef}
          className="absolute left-0 top-5 z-50 min-w-[110px] rounded-md border border-border bg-popover py-1 shadow-md"
        >
          <ul role="menu" className="text-xs">
            {BEAT_TYPES.map((bt) => (
              <li key={bt}>
                <button
                  type="button"
                  role="menuitem"
                  data-testid={`unplaced-beat-type-option-${beat.id}-${bt}`}
                  onClick={() => {
                    updateBeat(sceneId, beat.id, { beatType: bt });
                    setTypeMenuOpen(false);
                  }}
                  className={`block w-full px-3 py-1.5 text-left uppercase tracking-wide hover:bg-primary hover:text-primary-foreground ${bt === beat.beatType ? "font-medium" : ""}`}
                >
                  {t(`editor.beat.types.${bt}`, bt)}
                </button>
              </li>
            ))}
          </ul>
        </AnimatedDropdown>
      </div>

      <div className="min-w-0 flex-1">
        <EditorContent
          editor={editor}
          className="beat-inline-editor text-xs leading-relaxed text-foreground [&_.ProseMirror]:min-h-[1.5em] [&_.ProseMirror]:outline-none"
        />
      </div>

      <div ref={menuContainerRef} className="relative flex-shrink-0">
        <button
          type="button"
          data-testid={`beat-item-menu-${beat.id}`}
          disabled={locked}
          onClick={() => setMenuOpen((v) => !v)}
          className="rounded p-0.5 opacity-0 hover:bg-muted group-hover:opacity-100"
        >
          <MoreVertical className="h-3 w-3" />
        </button>
        <AnimatedDropdown
          open={!locked && menuOpen}
          onClose={() => setMenuOpen(false)}
          containerRef={menuContainerRef}
          className="absolute right-0 top-5 z-50 min-w-[160px] rounded-md border border-border bg-popover py-1 shadow-md"
        >
          <ul role="menu" className="text-xs">
            <li>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  editor?.commands.focus();
                  setMenuOpen(false);
                }}
                className="block w-full px-3 py-1.5 text-left hover:bg-primary hover:text-primary-foreground"
              >
                {t("editor.beat.unplacedMenuItems.edit")}
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                data-testid={`beat-menu-place-at-end-${beat.id}`}
                disabled={!mainEditor}
                onClick={handlePlaceAtEnd}
                className="block w-full px-3 py-1.5 text-left hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
              >
                {t("editor.beat.unplacedMenuItems.placeAtEnd")}
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                data-testid={`beat-menu-place-and-generate-${beat.id}`}
                disabled={!mainEditor}
                onClick={handlePlaceAtEndAndGenerate}
                className="block w-full px-3 py-1.5 text-left hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
              >
                {t("editor.beat.unplacedMenuItems.placeAtEndAndGenerate")}
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                disabled={loading}
                onClick={handleDuplicate}
                className="block w-full px-3 py-1.5 text-left hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
              >
                {t("editor.beat.unplacedMenuItems.duplicate")}
              </button>
            </li>
            <li>
              <button
                type="button"
                role="menuitem"
                data-testid={`beat-menu-delete-${beat.id}`}
                onClick={handleDelete}
                className="block w-full px-3 py-1.5 text-left text-red-600 hover:bg-primary hover:text-primary-foreground dark:text-red-400"
              >
                {t("editor.beat.unplacedMenuItems.delete")}
              </button>
            </li>
          </ul>
        </AnimatedDropdown>
      </div>
    </div>
  );
}
