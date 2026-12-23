/**
 * 利用者の停止で終わった送信の失敗の本文。Native（Rust）が同じ文字列を返す。
 * 停止に数えるのは、停止の合図が立っていて本文がこれと完全に一致する時だけ。
 */
export const AI_REQUEST_STOPPED_BY_USER = "AI_REQUEST_STOPPED_BY_USER" as const;
