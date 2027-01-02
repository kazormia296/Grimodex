//! 校閲の送信認可と拒否理由。
use grimodex_db::AppError;

use super::ABORTED_MESSAGE;
use PostEffectReject::*;

mod body;
mod candidates;
pub mod dispatch;

#[derive(Debug)]
pub enum PostEffectReject {
    OwnerInvalid,
    DestinationMismatch,
    BodyNotAuthorized,
    PermitRejected,
    Cancelled,
    Skipped,
    StateChanged,
    AuditRejected,
    InvalidResult,
    ProviderFailed(String),
    Database(AppError),
}

impl PostEffectReject {
    pub fn kind(&self) -> &'static str {
        match self {
            OwnerInvalid => "owner_invalid",
            DestinationMismatch => "destination_mismatch",
            BodyNotAuthorized => "body_not_authorized",
            PermitRejected => "permit_rejected",
            Cancelled => "cancelled",
            Skipped => "impact_settings_check",
            StateChanged => "state_changed",
            AuditRejected => "audit_rejected",
            InvalidResult => "invalid_result",
            ProviderFailed(_) => "provider_failed",
            Database(_) => "database",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            ProviderFailed(message) => message,
            Cancelled => ABORTED_MESSAGE,
            Skipped => "項目の設定を確認できないため、この場面は確認していません",
            _ => self.kind(),
        }
    }
}
