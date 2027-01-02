import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";

interface SynopsisDraftChoiceProps {
  field: "synopsis" | "intent";
  text: string;
  /** `inside` は、焦点がこの画面の内側にあったか。画面が閉じる前に、欄へ移すため。 */
  onUse: (inside: boolean) => void;
  onKeepSaved: (inside: boolean) => void;
  onEscape: () => void;
}

/** 項目の値がほかで変わった時に、保存できていない文と保存済みの文のどちらを使うか選ばせる。 */
export default function SynopsisDraftChoice({
  field,
  text,
  onUse,
  onKeepSaved,
  onEscape,
}: SynopsisDraftChoiceProps) {
  const { t } = useTranslation();
  const labelId = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  const key = `editor.synopsis.unsaved.${field}` as const;
  const button = (label: string, choose: (inside: boolean) => void) => (
    <button
      type="button"
      // 押しても欄から焦点を移さない。開いて打つ欄が、押す前に閉じないため。
      onMouseDown={(event) => event.preventDefault()}
      // 押し続けの繰り返しで、次に出る文まで選ばない。
      onKeyDown={(event) => event.repeat && event.preventDefault()}
      onClick={(event) => {
        // 続けて押した 2 度目は、同じ場所に出た次の文を選んだ物ではない。
        if (event.detail > 1) return;
        choose(!!groupRef.current?.contains(document.activeElement));
      }}
      className="rounded border border-border px-2 py-0.5 text-foreground hover:bg-accent"
    >
      {label}
    </button>
  );
  return (
    <div
      ref={groupRef}
      role="group"
      aria-labelledby={labelId}
      // 文を選んで写す時も、焦点を欄の外へ出さない。
      tabIndex={-1}
      onKeyDown={(event) => {
        // 一覧の行などがこの欄の Enter と Space の既定の動きを止めると、選ぶボタンが押せない。
        // ここでは伝播だけを止め、ボタンの押下は既定の動きのまま残す。
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        // Escape は親の画面の操作（拡大の解除、一覧の選択の解除）へ届かせない。
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onEscape();
        }
      }}
      className="mb-1 space-y-1 rounded border border-border bg-muted/40 px-2 py-1.5 text-xs outline-none"
    >
      <p id={labelId} role="status" className="text-muted-foreground">
        {t(`${key}.choose`)}
      </p>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-foreground select-text">
        {t("editor.synopsis.unsaved.quoted", { text })}
      </p>
      <div className="flex flex-wrap gap-1">
        {button(t(`${key}.use`), onUse)}
        {button(t(`${key}.keepSaved`), onKeepSaved)}
      </div>
    </div>
  );
}
