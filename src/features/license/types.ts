/**
 * ライセンス状態（ライセンス認証設計書 §3）。
 * Rust の `get_license_state` が返す状態名と 1:1。
 * `disabled` では認証記録の有無によらず編集を制限しない。
 */
export type LicenseStatus =
  | "trial"
  | "trial_expired"
  | "licensed"
  | "grace"
  | "license_stale"
  | "revoked"
  | "disabled";

/** `get_license_state` / `activate_license` 等が返す DTO（IPC は camelCase）。 */
export interface LicenseStateDto {
  licensingEnabled: boolean;
  /** お礼の表示専用。認証記録がない場合や旧版では省略される。 */
  hasPriorActivation?: boolean;
  status: LicenseStatus;
  trialDaysRemaining: number | null;
  graceDaysRemaining: number | null;
  keyTail: string | null;
  activatedAt: string | null;
  lastValidatedAt: string | null;
}
