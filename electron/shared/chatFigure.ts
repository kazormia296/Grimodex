/**
 * チャットの返事に出す関係図の型と上限。
 * AI が書いた引数は信頼しない。画面・記録・送信で使う前に検査する。
 */

export const CHAT_FIGURE_LIMITS = {
  titleChars: 60,
  nodes: 40,
  edges: 60,
  edgeLabelChars: 40,
  noteChars: 200,
  nodeKeyChars: 40,
  nodeNameChars: 100,
  summaryChars: 4000,
} as const;

export type ChatFigureEdgeDirection = "forward" | "none";

export interface ChatFigureNode {
  readonly key: string;
  /** 図を作った時の名前（控え）。画面は作品の今の名前を優先する。 */
  readonly name: string;
  /** 作品の Codex 項目。作品に無い項目は null。 */
  readonly codexId: string | null;
}

export interface ChatFigureEdge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly direction: ChatFigureEdgeDirection;
}

export interface ChatFigure {
  readonly version: 1;
  readonly kind: "relation";
  readonly title: string;
  readonly nodes: readonly ChatFigureNode[];
  readonly edges: readonly ChatFigureEdge[];
  readonly note: string | null;
}
