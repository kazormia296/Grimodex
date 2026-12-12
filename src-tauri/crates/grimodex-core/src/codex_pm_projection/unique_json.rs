//! 通常の Value では同名キーが上書きされるため、格納時に各オブジェクトで検査する。
use crate::codex_pm_domain::{inspect, Field, Held};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::fmt;

// serde_json の再帰上限 128 の半分に留め、深い入力を解析失敗（Invalid）と混同しない。
const MAX_JSON_DEPTH: usize = 64;

pub(super) fn parse(field: Field, raw: &str) -> Result<Value, Held> {
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut bytes = raw.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b'\\' if in_string => {
                bytes.next();
            }
            b'"' => in_string = !in_string,
            b'{' | b'[' if !in_string => {
                depth += 1;
                if depth > MAX_JSON_DEPTH {
                    return Err(Held::Unsupported);
                }
            }
            b'}' | b']' if !in_string => depth = depth.saturating_sub(1),
            _ => (),
        }
    }
    serde_json::from_str(raw)
        .map(|UniqueValue(doc)| doc)
        .map_err(|error| {
            // serde_json は単独サロゲート・数値の範囲外も Syntax に分類する。
            if error.is_syntax() && valid_unrepresentable(field, raw).is_some() {
                Held::Unsupported
            } else {
                Held::Invalid
            }
        })
}

// 診断専用。元の JSON 文法を確かめてから、文字列の同一性・数値の型を保つ
// 検査用の文書で、重複キーと末尾までの PM 構造を調べる。候補には使わない。
// IgnoredAny は、文字列を UTF-8、数値を有限な f64 にすることなく JSON を検査できる。
fn valid_unrepresentable(field: Field, mut raw: &str) -> Option<()> {
    serde_json::from_str::<de::IgnoredAny>(raw).ok()?;
    let mut shape = Vec::new();
    while let Some(start) = raw.find(|c: char| c == '"' || c == '-' || c.is_ascii_digit()) {
        shape.extend_from_slice(&raw.as_bytes()[..start]);
        let mut stream =
            serde_json::Deserializer::from_str(&raw[start..]).into_iter::<de::IgnoredAny>();
        stream.next()?.ok()?;
        let (token, tail) = raw[start..].split_at(stream.byte_offset());
        if token.starts_with('"') {
            let encoded = serde_json::Deserializer::from_str(token)
                .deserialize_bytes(DiagnosticText)
                .ok()?;
            serde_json::to_writer(&mut shape, &encoded).ok()?;
        } else {
            shape.push(b'0');
        }
        raw = tail;
    }
    shape.extend_from_slice(raw.as_bytes());
    let UniqueValue(doc) = serde_json::from_slice(&shape).ok()?;
    match inspect(field, &doc) {
        Err(Held::Invalid) => None,
        _ => Some(()),
    }
}

// serde_json の bytes reader は単独サロゲートを含む文字列を WTF-8 で渡す。
// escape_ascii は可逆なので、同名キーだけが衝突し、ASCII の PM 構造名も変わらない。
struct DiagnosticText;

impl Visitor<'_> for DiagnosticText {
    type Value = String;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON string")
    }

    fn visit_bytes<E>(self, bytes: &[u8]) -> Result<String, E> {
        Ok(bytes.escape_ascii().to_string())
    }
}

struct UniqueValue(Value);

impl<'de> Deserialize<'de> for UniqueValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniqueVisitor).map(Self)
    }
}

struct UniqueVisitor;

impl<'de> Visitor<'de> for UniqueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value with unique object keys")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some((key, UniqueValue(value))) = map.next_entry()? {
            if object.insert(key, value).is_some() {
                return Err(de::Error::custom("duplicate JSON key"));
            }
        }
        Ok(Value::Object(object))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(UniqueValue(item)) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
        Ok(v.into())
    }
}
