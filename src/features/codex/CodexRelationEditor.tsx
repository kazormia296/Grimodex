import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { CodexRelationReviewProposal } from "./codexStructureExtractionStore";
import { CodexRelationReading } from "./CodexRelationReading";
import {
  registerRelationDraftFlusher,
  type RelationDraftFlush,
} from "./relationEditQueue";

/** 関係の直し 1 回分。名前は確定（blur・Enter・画面を閉じる）の時だけ送る。 */
export interface CodexRelationEditPatch {
  readonly directionality?: "directed" | "symmetric";
  readonly forwardLabel?: string;
  readonly inverseLabel?: string | null;
}

export interface CodexRelationEditorProps {
  readonly proposal: CodexRelationReviewProposal;
  /**
   * 直しを送る。解決した時には store が更新済み。`false` は保存に失敗した
   * （打ちかけは欄に残り、次の確定で送り直す）。
   */
  readonly onChange: (patch: CodexRelationEditPatch) => Promise<boolean>;
  readonly onSwapEndpoints?: () => void;
  readonly disabled?: boolean;
}

type LabelField = "forwardLabel" | "inverseLabel";

/** 確定の 1 件分の patch。空の表の名前は null（送ると API が拒否し、通知になるため送らない）。 */
function labelPatch(
  field: LabelField,
  text: string,
): CodexRelationEditPatch | null {
  if (field === "forwardLabel") {
    const label = text.trim();
    return label ? { forwardLabel: label } : null;
  }
  return { inverseLabel: text.trim() || null };
}

const normalizeLabel = (text: string | null | undefined): string =>
  (text ?? "").trim();

/**
 * 名前欄の打ちかけ。打鍵ごとには送らず、blur・Enter（変換中を除く）・画面を閉じる時に送る。
 *
 * - 表示は、打ちかけがあればそれ、無ければ保存済みの値。
 * - 送った分が全部解決し、その後に打ち直しが無い時だけ打ちかけを外す。送信中に打ち直した分は残す。
 * - 送る前に、保存済みと同じ値なら送らない（版を足さない）。
 * - 閉じる時は blur が届かない（Chromium は外れる時に blur を流さない）ので、cleanup で送る。
 *   閉じても projection は残る（CodexStructureExtractDialog の handleClose は clearProjection しない）
 *   ので送れる。送れない（一致・適用済み）時は、CodexRelationProposalReview が黙って捨てる。
 *   変換中に閉じた時は、未確定の変換文字を送らず、変換の直前の値を送る。
 */
function useLabelDraft(
  field: LabelField,
  stored: string,
  onChange: CodexRelationEditorProps["onChange"],
) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const dirtyRef = useRef(false); // 打ったが、まだ送っていない
  const inFlightRef = useRef(0); // 送って、まだ解決していない数
  const composingRef = useRef(false);
  const compositionBaseRef = useRef<string | null>(null);
  const commitAfterCompositionRef = useRef(false); // 変換が終わった時に送る（blur・適用の前の送り出し）
  const latestRef = useRef({ stored, onChange });
  const submitRef = useRef<(text: string) => void>(() => {});

  // 描画の後に最新の値を入れる。閉じる時の cleanup は、最後の描画の値を読む。
  useLayoutEffect(() => {
    latestRef.current = { stored, onChange };
  });

  const showDraft = (text: string | null) => {
    draftRef.current = text;
    setDraft(text);
  };

  const settle = (sent: string, ok: boolean) => {
    inFlightRef.current -= 1;
    if (!ok) {
      dirtyRef.current = true; // 失敗した分は未送信に戻し、次の確定で送り直す
      return;
    }
    if (
      inFlightRef.current === 0 &&
      !dirtyRef.current &&
      draftRef.current === sent
    ) {
      showDraft(null);
    }
  };

  const submit = (text: string) => {
    const patch = labelPatch(field, text);
    dirtyRef.current = false;
    if (!patch) {
      showDraft(null); // 空の表の名前は送らず、保存済みの名前に戻す
      return;
    }
    if (
      inFlightRef.current === 0 &&
      normalizeLabel(text) === normalizeLabel(latestRef.current.stored)
    ) {
      showDraft(null); // 保存済みと同じ値は送らない
      return;
    }
    inFlightRef.current += 1;
    void latestRef.current.onChange(patch).then(
      (ok) => settle(text, ok),
      () => settle(text, false),
    );
  };

  const commit = () => {
    if (!dirtyRef.current || draftRef.current === null) return;
    submit(draftRef.current);
  };

  /**
   * 送っていない打ちかけを送り出す（適用・承認の前に呼ぶ）。変換中は送らず、変換が終わった時に送る。
   */
  const flush = (): RelationDraftFlush => {
    if (!dirtyRef.current) return "sent";
    if (composingRef.current) {
      commitAfterCompositionRef.current = true;
      return "composing";
    }
    commit();
    return "sent";
  };

  useLayoutEffect(() => {
    submitRef.current = submit;
  });

  useEffect(
    () => () => {
      if (!dirtyRef.current) return;
      const text = composingRef.current
        ? compositionBaseRef.current
        : draftRef.current;
      if (text !== null) submitRef.current(text);
    },
    [],
  );

  return {
    value: draft ?? stored,
    flush,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      dirtyRef.current = true;
      showDraft(event.target.value);
    },
    onBlur: () => {
      if (composingRef.current) {
        commitAfterCompositionRef.current = true;
        return;
      }
      commit();
    },
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      // 変換の確定の Enter では送らない（Chrome は isComposing、Safari は keyCode 229）。
      if (
        event.key !== "Enter" ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229 ||
        composingRef.current
      ) {
        return;
      }
      commit();
    },
    onCompositionStart: (event: CompositionEvent<HTMLInputElement>) => {
      composingRef.current = true;
      compositionBaseRef.current = event.currentTarget.value;
    },
    onCompositionEnd: () => {
      composingRef.current = false;
      if (commitAfterCompositionRef.current) {
        commitAfterCompositionRef.current = false;
        commit();
      }
    },
  };
}

/**
 * Directionality + label editor for a Relation proposal (spec §21 Relation Card).
 */
export function CodexRelationEditor({
  proposal,
  onChange,
  onSwapEndpoints,
  disabled = false,
}: CodexRelationEditorProps) {
  const { t } = useTranslation();
  const relation = proposal.proposal.payload.relation;
  const symmetric = relation.directionality === "symmetric";
  const forwardLabel = useLabelDraft(
    "forwardLabel",
    relation.forwardLabel,
    onChange,
  );
  const inverseLabel = useLabelDraft(
    "inverseLabel",
    symmetric ? relation.forwardLabel : (relation.inverseLabel ?? ""),
    onChange,
  );

  // 適用の前に名前欄の打ちかけを送れるよう、送り出し口を登録する（外れる時に登録を外す）。
  const flushRef = useRef<() => RelationDraftFlush>(() => "sent");
  useLayoutEffect(() => {
    flushRef.current = () => {
      const forward = forwardLabel.flush();
      const inverse = inverseLabel.flush();
      return forward === "composing" || inverse === "composing"
        ? "composing"
        : "sent";
    };
  });
  useEffect(() => registerRelationDraftFlusher(() => flushRef.current()), []);

  return (
    <div
      className="flex flex-col gap-2 rounded border border-border px-2 py-2"
      data-testid="codex-relation-editor"
    >
      <span className="text-xs font-medium text-foreground">
        {t("codex.structureReview.relationEditor.title")}
      </span>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div>
          <span className="text-muted-foreground">Subject</span>
          <p className="truncate font-medium">{proposal.subjectLabel}</p>
        </div>
        <div>
          <span className="text-muted-foreground">Object</span>
          <p className="truncate font-medium">{proposal.objectLabel}</p>
        </div>
      </div>
      <CodexRelationReading
        from={proposal.subjectLabel}
        to={proposal.objectLabel}
        label={forwardLabel.value}
      />
      <button
        type="button"
        className="self-start rounded px-1.5 py-0.5 text-[10px] text-primary hover:bg-primary/10 disabled:opacity-40"
        disabled={disabled || !onSwapEndpoints}
        onClick={() => onSwapEndpoints?.()}
        data-testid="codex-relation-swap-endpoints"
      >
        {t("codex.structureReview.relationEditor.swapEndpoints")}
      </button>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">Directionality</span>
        <select
          className="rounded border border-input bg-background px-2 py-1 text-sm"
          value={relation.directionality}
          disabled={disabled}
          onChange={(event) => {
            void onChange({
              directionality: event.target.value as "directed" | "symmetric",
            });
          }}
          data-testid="codex-relation-directionality"
        >
          <option value="directed">
            {t("codex.structureReview.relationCard.directionality.directed")}
          </option>
          <option value="symmetric">
            {t("codex.structureReview.relationCard.directionality.symmetric")}
          </option>
        </select>
      </label>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">Forward Label</span>
        <input
          className="rounded border border-input bg-background px-2 py-1 text-sm"
          value={forwardLabel.value}
          disabled={disabled}
          onChange={forwardLabel.onChange}
          onBlur={forwardLabel.onBlur}
          onKeyDown={forwardLabel.onKeyDown}
          onCompositionStart={forwardLabel.onCompositionStart}
          onCompositionEnd={forwardLabel.onCompositionEnd}
          data-testid="codex-relation-forward-label"
        />
      </label>

      <label className="flex flex-col gap-1 text-xs">
        <span className="text-muted-foreground">Inverse Label</span>
        <input
          className="rounded border border-input bg-background px-2 py-1 text-sm disabled:opacity-50"
          value={inverseLabel.value}
          disabled={disabled || symmetric}
          onChange={inverseLabel.onChange}
          onBlur={inverseLabel.onBlur}
          onKeyDown={inverseLabel.onKeyDown}
          onCompositionStart={inverseLabel.onCompositionStart}
          onCompositionEnd={inverseLabel.onCompositionEnd}
          data-testid="codex-relation-inverse-label"
        />
      </label>

      <p className="text-[10px] text-muted-foreground">
        Validity: {proposal.proposal.payload.validity}
      </p>
    </div>
  );
}
