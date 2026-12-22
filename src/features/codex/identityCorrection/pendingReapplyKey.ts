/**
 * 当て直しが済んでいない規則の版（撤回のあとの当て直しに失敗したもの）の ID を、作品設定
 * （project_settings）に置く鍵。値は ID の JSON 配列だけで、表記・項目名・場面名・理由・本文は
 * 入れない。依存を持たない小さな module にして、設定の api から読んでも起動時 graph を増やさない。
 */
export const CODEX_PENDING_REAPPLY_SETTING_KEY =
  "codex.identityCorrection.pendingReapply";
