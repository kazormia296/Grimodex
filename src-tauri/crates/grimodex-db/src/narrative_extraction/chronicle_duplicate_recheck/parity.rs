//! Native half of the Chronicle title parity check.
//!
//! The renderer and Native each decide whether two titles are the same event
//! title. The shared fixture records, per stage, the input forms and one digest
//! per range of scalar values. This test reproduces the digests on the Native
//! side; `electron/shared/chronicleTitleParity.test.ts` reproduces them on the
//! renderer side under the Electron runtime. When both pass, the two sides give
//! the same result for every input listed in the fixture.
//!
//! The guarantee covers the listed inputs (every scalar value that Unicode 17.0
//! assigns, alone and in the listed contexts), not arbitrary strings. Values a
//! newer Unicode version added are left out on purpose: the two sides know them
//! at different times, and that is a difference between Unicode versions, not
//! between the comparisons. The product carries no table.

use std::collections::HashMap;
use std::io::Write;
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
const SURROGATE_FIRST: u32 = 0xD800;
const SURROGATE_LAST: u32 = 0xDFFF;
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
    #[serde(rename = "scalarSet")]
    scalar_set: ScalarSet,
    #[serde(rename = "recordedWith")]
    recorded_with: Value,
    stages: HashMap<String, StageFixture>,
}

#[derive(Deserialize)]
struct ScalarSet {
    /// The Unicode version whose assigned values the set holds ("17.0").
    unicode: String,
    #[serde(rename = "assignedRanges")]
    assigned_ranges: String,
}

/// The scalar values the fixture compares, as ascending inclusive ranges. A set
/// that is empty or malformed is an error, so that an emptied set cannot make
/// the check compare nothing.
fn parse_scalar_set(text: &str) -> Vec<(u32, u32)> {
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for part in text.split(',') {
        let (low, high) = part
            .split_once('-')
            .unwrap_or_else(|| panic!("bad scalar range {part:?}"));
        let low =
            u32::from_str_radix(low, 16).unwrap_or_else(|_| panic!("bad scalar range {part:?}"));
        let high =
            u32::from_str_radix(high, 16).unwrap_or_else(|_| panic!("bad scalar range {part:?}"));
        assert!(
            low <= high
                && high < SCALAR_LIMIT
                && !(low <= SURROGATE_LAST && high >= SURROGATE_FIRST),
            "scalar range {part:?} is empty, out of range or holds surrogates"
        );
        if let Some(&(_, previous_high)) = ranges.last() {
            assert!(low > previous_high, "scalar ranges must ascend: {part:?}");
        }
        ranges.push((low, high));
    }
    ranges
}

fn in_scalar_set(set: &[(u32, u32)], value: u32) -> bool {
    set.binary_search_by(|&(low, high)| {
        if high < value {
            std::cmp::Ordering::Less
        } else if low > value {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    })
    .is_ok()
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

fn range_digest(stage: Stage, forms: &[(&str, &str)], set: &[(u32, u32)], range: u32) -> String {
    let start = range * RANGE_SIZE;
    let end = (start + RANGE_SIZE).min(SCALAR_LIMIT);
    let mut hasher = Sha256::new();
    let mut input = String::new();
    for value in start..end {
        // Only the fixture's scalar set (surrogates are never in it and cannot
        // be a Rust `char`).
        if !in_scalar_set(set, value) {
            continue;
        }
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

fn stage_digests(stage: Stage, forms: &[(&str, &str)], set: &[(u32, u32)]) -> Vec<String> {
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
                        done.push((range, range_digest(stage, forms, set, range)));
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

/// Says, without failing, that this build knows a Unicode version other than the
/// one the fixture's scalar set was taken from (DR-SRA1-G-3). It is the signal
/// that the baseline can move once both sides know the newer version. It writes
/// to stderr directly: the test harness hides what a passing test prints with
/// `print!`, and this line is meant to be seen in the CI log.
fn note_unicode_version_drift(fixture_unicode: &str) {
    let known = [
        ("Rust std", char::UNICODE_VERSION),
        (
            "unicode-normalization",
            unicode_normalization::UNICODE_VERSION,
        ),
    ];
    let differing: Vec<String> = known
        .iter()
        .filter(|(_, version)| format!("{}.{}", version.0, version.1) != fixture_unicode)
        .map(|(name, version)| format!("{name} {}", version_text(*version)))
        .collect();
    if differing.is_empty() {
        return;
    }
    let _ = writeln!(
        std::io::stderr(),
        "[title-parity] note (not a failure): the fixture compares the values Unicode {fixture_unicode} \
         assigns; this build knows {}. Once Native and Electron both know the newer version, \
         move the baseline (see the fixture's note).",
        differing.join(", ")
    );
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
    let set = parse_scalar_set(&typed.scalar_set.assigned_ranges);
    for (name, stage) in STAGES {
        let forms = split_forms(name, &typed.stages[name].forms);
        fixture["stages"][name]["digests"] = json!(stage_digests(stage, &forms, &set));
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
    let set = parse_scalar_set(&fixture.scalar_set.assigned_ranges);
    note_unicode_version_drift(&fixture.scalar_set.unicode);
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
        let actual = stage_digests(stage, &split_forms(name, &recorded.forms), &set);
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
