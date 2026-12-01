//! Shared MP-8 digest format for Mastra tool outputs.
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) fn digest_value(value: &Value) -> String {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}
