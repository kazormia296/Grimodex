// 呼び手と IPC レーンは定数を直接読む。false の分岐と通知の import を bundler が落とせる。
// PR 5 の後、利用者の許可を得て main の enabled と同時にだけ反転する。
// renderer だけ開くと通知が拒否され、main だけ開くと Run がなく agent の書き込みが拒否される。
export const AGENT_RUN_NOTIFY_ENABLED = false as const;
