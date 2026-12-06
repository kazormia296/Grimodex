//! Native half of the Chronicle title parity check.
//!
//! The renderer and Native each decide whether two titles are the same event
//! title. The shared fixture records, per stage, the input forms and one digest
//! per range of scalar values. This test reproduces the digests on the Native
//! side; `electron/shared/chronicleTitleParity.test.ts` reproduces them on the
//! renderer side under the Electron runtime. When both pass, the two sides give
//! the same result for every input listed in the fixture.
//!
//! The guarantee covers the listed inputs (every Unicode scalar value alone and
//! in the listed contexts), not arbitrary strings. The product carries no table.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{lowercase_title, nfc_title, normalize_title, trim_title_edges};

const FIXTURE: &str = include_str!("../../../tests/fixtures/chronicle_title_parity_digests.json");
const FIXTURE_FILE: &str = "tests/fixtures/chronicle_title_parity_digests.json";
const WRITE_ENV: &str = "GRIMODEX_TITLE_PARITY_WRITE";
const SCHEMA: &str = "chronicle-title-parity/1";
const RANGE_SIZE: u32 = 4096;
const SCALAR_LIMIT: u32 = 0x11_0000;
const RANGE_COUNT: u32 = SCALAR_LIMIT.div_ceil(RANGE_SIZE);
const PLACEHOLDER: &str = "{c}";

type Stage = fn(&str) -> String;

fn trim_stage(title: &str) -> String {
    trim_title_edges(title).to_owned()
}

const STAGES: [(&str, Stage); 4] = [
    ("trim", trim_stage),
    ("nfc", nfc_title),
    ("lowercase", lowercase_title),
    ("pipeline", normalize_title),
];

#[derive(Deserialize)]
struct Fixture {
    schema: String,
    #[serde(rename = "rangeSize")]
    range_size: u32,
    #[serde(rename = "recordedWith")]
    recorded_with: Value,
    stages: HashMap<String, StageFixture>,
}

#[derive(Deserialize)]
struct StageFixture {
    forms: Vec<String>,
    digests: Vec<String>,
}

fn split_forms<'a>(stage: &str, forms: &'a [String]) -> Vec<(&'a str, &'a str)> {
    // The bare form is the scalar value alone. Without it a stage could be
    // recorded over no input at all and both sides would pass.
    assert!(
        forms.iter().any(|form| form == PLACEHOLDER),
        "stage {stage:?} needs the bare {PLACEHOLDER} form"
    );
    forms
        .iter()
        .map(|form| {
            let (prefix, suffix) = form
                .split_once(PLACEHOLDER)
                .unwrap_or_else(|| panic!("form {form:?} has no {PLACEHOLDER}"));
            assert!(
                !suffix.contains(PLACEHOLDER),
                "form {form:?} has more than one {PLACEHOLDER}"
            );
            (prefix, suffix)
        })
        .collect()
}

fn range_digest(stage: Stage, forms: &[(&str, &str)], range: u32) -> String {
    let start = range * RANGE_SIZE;
    let end = (start + RANGE_SIZE).min(SCALAR_LIMIT);
    let mut hasher = Sha256::new();
    let mut input = String::new();
    for value in start..end {
        // Surrogates are not scalar values and cannot be a Rust `char`.
        let Some(scalar) = char::from_u32(value) else {
            continue;
        };
        for (prefix, suffix) in forms {
            input.clear();
            input.push_str(prefix);
            input.push(scalar);
            input.push_str(suffix);
            let output = stage(&input);
            hasher.update(output.len().to_string().as_bytes());
            hasher.update(b":");
            hasher.update(output.as_bytes());
        }
    }
    hex::encode(&hasher.finalize()[..8])
}

fn stage_digests(stage: Stage, forms: &[(&str, &str)]) -> Vec<String> {
    let workers = std::thread::available_parallelism()
        .map_or(4, usize::from)
        .min(16);
    let next = AtomicU32::new(0);
    let mut digests = vec![String::new(); RANGE_COUNT as usize];
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        let range = next.fetch_add(1, Ordering::Relaxed);
                        if range >= RANGE_COUNT {
                            return done;
                        }
                        done.push((range, range_digest(stage, forms, range)));
                    }
                })
            })
            .collect();
        for handle in handles {
            for (range, digest) in handle.join().expect("range worker") {
                digests[range as usize] = digest;
            }
        }
    });
    digests
}

fn version_text(version: (u8, u8, u8)) -> String {
    format!("{}.{}.{}", version.0, version.1, version.2)
}

fn native_versions() -> Value {
    json!({
        "std": version_text(char::UNICODE_VERSION),
        "unicodeNormalization": version_text(unicode_normalization::UNICODE_VERSION),
    })
}

fn failure_message(differences: &[String], recorded_with: &Value) -> String {
    format!(
        "The Native title comparison no longer reproduces the digests shared with the renderer.\n\
         {}\n\
         This build (Native): {}\n\
         Recorded with: {}\n\
         A toolchain or dependency update that moved one side's Unicode tables, or an edit to a \
         stage, is the usual cause. The difference is real, not flaky: Native and the renderer \
         may now treat some titles as different. Find the scalar values in the range, decide \
         which side is right, fix it, and only then re-record the fixture \
         ({WRITE_ENV}=1, see its note).",
        differences.join("\n"),
        native_versions(),
        recorded_with,
    )
}

fn write_fixture() {
    let mut fixture: Value = serde_json::from_str(FIXTURE).expect("parity fixture");
    let typed: Fixture = serde_json::from_str(FIXTURE).expect("parity fixture");
    for (name, stage) in STAGES {
        let forms = split_forms(name, &typed.stages[name].forms);
        fixture["stages"][name]["digests"] = json!(stage_digests(stage, &forms));
    }
    fixture["recordedWith"]["rust"] = native_versions();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(FIXTURE_FILE);
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&fixture).expect("serialize fixture") + "\n",
    )
    .expect("write parity fixture");
}

#[test]
fn native_title_stages_reproduce_the_shared_digests_for_every_scalar_value() {
    if std::env::var(WRITE_ENV).as_deref() == Ok("1") {
        write_fixture();
        return;
    }
    let fixture: Fixture = serde_json::from_str(FIXTURE).expect("parity fixture");
    assert_eq!(fixture.schema, SCHEMA);
    assert_eq!(fixture.range_size, RANGE_SIZE);
    assert_eq!(
        fixture.stages.len(),
        STAGES.len(),
        "unknown stage in fixture"
    );
    let mut differences = Vec::new();
    for (name, stage) in STAGES {
        let recorded = fixture
            .stages
            .get(name)
            .unwrap_or_else(|| panic!("stage {name:?} is missing from the fixture"));
        assert_eq!(
            recorded.digests.len(),
            RANGE_COUNT as usize,
            "stage {name:?} must record {RANGE_COUNT} ranges"
        );
        let actual = stage_digests(stage, &split_forms(name, &recorded.forms));
        let differing: Vec<usize> = (0..actual.len())
            .filter(|&range| actual[range] != recorded.digests[range])
            .collect();
        if let Some(&first) = differing.first() {
            let low = first as u32 * RANGE_SIZE;
            differences.push(format!(
                "stage {name:?}: {} of {RANGE_COUNT} ranges differ; the first is range {first} \
                 (U+{low:04X}..U+{:04X})",
                differing.len(),
                (low + RANGE_SIZE - 1).min(SCALAR_LIMIT - 1),
            ));
        }
    }
    assert!(
        differences.is_empty(),
        "{}",
        failure_message(&differences, &fixture.recorded_with)
    );
}
