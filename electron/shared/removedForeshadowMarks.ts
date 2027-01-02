/** 作者がその画面で消した伏線の印。作者の通常の保存だけが送る。 */
export interface RemovedForeshadowMarks {
  setupIds: string[];
  /** 回収の印を消した伏線。 */
  foreshadowIds: string[];
}

export const MAX_REMOVED_FORESHADOW_MARKS = 10_000;
export const MAX_REMOVED_FORESHADOW_ID_LENGTH = 512;
