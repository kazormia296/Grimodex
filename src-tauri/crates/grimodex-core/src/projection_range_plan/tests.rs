use super::{plan, Basis, Coverage, Document, Outcome, Row};
use Coverage::{Excluded, Marked, Writable};
use Outcome::{Empty, FillUnmarked, FullyCovered, InvalidRange, New, Overlap, UnconfirmedBasis};

const BASIS: Basis<'static> = Basis {
    field: "p1/entry1/phase1/body",
    version: "v1",
    coordinates: "writer-text-utf16",
};

fn row(from: i64, to: i64) -> Row<'static> {
    Row {
        basis: Some(BASIS),
        from,
        to,
        attributes_compatible: true,
    }
}

// 主結果と入力行を一組にして並べ替え、件数と各添字の両方を照合する。
fn expect_plan(doc: Option<&Document<'_>>, cases: &[(Row<'_>, Outcome)]) {
    let mut cases = cases.to_vec();
    for _ in 0..2 {
        let (rows, expected): (Vec<_>, Vec<_>) = cases.iter().copied().unzip();
        assert_eq!(plan(doc, &rows), expected);
        cases.reverse();
    }
}

#[test]
fn mixed_coverage_is_classified_for_each_whole_row() {
    let doc = Document {
        basis: BASIS,
        runs: &[
            ("ab", Writable),
            ("😀", Marked),
            ("c", Marked),
            ("de", Writable),
            ("f", Marked),
            ("g", Excluded),
            ("hi", Writable),
            ("j", Marked),
            ("kl", Writable),
        ],
    };
    expect_plan(
        Some(&doc),
        &[
            (row(6, 10), Outcome::Excluded), // 未記録・既存印・排他・未記録
            (row(2, 5), FullyCovered),       // 絵文字とその次の既存印
            (row(14, 16), InvalidRange),
            (row(11, 13), FillUnmarked),
            (row(10, 11), New),
            (row(5, 6), New),
            (row(8, 8), Empty),
            (row(0, 2), New),
        ],
    );
    expect_plan(Some(&doc), &[(row(0, 6), FillUnmarked), (row(6, 7), New)]);
}

#[test]
fn endpoints_are_exact_even_for_empty_rows() {
    let doc = Document {
        basis: BASIS,
        runs: &[("a😀bc", Writable)],
    };
    expect_plan(
        Some(&doc),
        &[
            (row(4, 5), New),
            (row(0, 1), New),
            (row(1, 3), New),
            (row(2, 2), InvalidRange),
            (row(-1, -1), InvalidRange),
            (row(6, 6), InvalidRange),
            (row(3, 3), Empty),
            (row(5, 5), Empty),
        ],
    );
    for invalid in [
        row(2, 4),
        row(1, 2),
        row(i64::MIN, 3),
        row(1, i64::MAX),
        row(3, 1),
    ] {
        expect_plan(Some(&doc), &[(invalid, InvalidRange), (row(1, 3), Overlap)]);
    }
}

#[test]
fn duplicates_containment_chains_and_adjacency_have_no_ordered_winner() {
    let doc = Document {
        basis: BASIS,
        runs: &[("abcdefghijkl", Writable)],
    };
    expect_plan(
        Some(&doc),
        &[
            (row(9, 10), New),
            (row(2, 3), Overlap),
            (row(0, 5), Overlap),
            (row(10, 12), Overlap),
            (row(7, 9), Overlap),
            (row(3, 4), Overlap),
            (row(4, 8), Overlap),
            (row(10, 12), Overlap),
        ],
    );
}

#[test]
fn unknown_binding_or_incompatible_attributes_do_not_clear_a_competing_row() {
    let doc = Document {
        basis: BASIS,
        runs: &[("abcd", Writable)],
    };
    let bad_attrs = Row {
        attributes_compatible: false,
        ..row(2, 3)
    };
    expect_plan(
        Some(&doc),
        &[
            (row(0, 2), New),
            (bad_attrs, Outcome::IncompatibleAttributes),
            (row(2, 3), Overlap),
            (row(3, 4), New),
        ],
    );
    for basis in [
        None,
        Some(Basis {
            field: " ",
            ..BASIS
        }),
        Some(Basis {
            version: "",
            ..BASIS
        }),
        Some(Basis {
            coordinates: "",
            ..BASIS
        }),
    ] {
        expect_plan(
            Some(&doc),
            &[
                (Row { basis, ..row(1, 2) }, UnconfirmedBasis),
                (row(0, 2), UnconfirmedBasis),
                (bad_attrs, Outcome::IncompatibleAttributes),
                (row(2, 3), Overlap), // 同じ座標で確認できた重複は残す
                (row(3, 4), UnconfirmedBasis),
                (row(2, 2), Empty),
                (row(5, 6), InvalidRange),
            ],
        );
    }
}

#[test]
fn rows_after_a_beat_cannot_be_compared_across_coordinate_systems() {
    let counting = Document {
        basis: BASIS,
        runs: &[("b", Excluded), ("x", Writable)],
    };
    let skipping = Document {
        basis: Basis {
            coordinates: "skip-beats-utf16",
            ..BASIS
        },
        runs: &[("x", Writable)],
    };
    let counted = row(1, 2);
    let skipped = Row {
        basis: Some(skipping.basis),
        ..row(0, 1)
    };
    for (doc, target, other) in [(&counting, counted, skipped), (&skipping, skipped, counted)] {
        expect_plan(
            Some(doc),
            &[(target, UnconfirmedBasis), (other, UnconfirmedBasis)],
        );
        expect_plan(
            Some(doc),
            &[
                (target, New),
                (
                    Row {
                        to: other.from,
                        ..other
                    },
                    UnconfirmedBasis,
                ),
            ],
        );
    }
}

#[test]
fn identical_offsets_from_another_stored_field_or_version_do_not_compete() {
    let doc = Document {
        basis: BASIS,
        runs: &[("x", Writable)],
    };
    for basis in [
        Basis {
            field: "p1/entry1/phase2/body",
            ..BASIS
        },
        Basis {
            version: "v2",
            ..BASIS
        },
    ] {
        expect_plan(
            Some(&doc),
            &[
                (row(0, 1), New),
                (
                    Row {
                        basis: Some(basis),
                        ..row(0, 1)
                    },
                    UnconfirmedBasis,
                ),
            ],
        );
    }
}

#[test]
fn equal_lengths_or_identical_offsets_are_not_binding_evidence() {
    let old = Document {
        basis: BASIS,
        runs: &[("ab", Writable)],
    };
    let replaced = Document {
        basis: Basis {
            version: "v2",
            ..BASIS
        },
        runs: &[("cd", Writable)],
    };
    let other_phase = Document {
        basis: Basis {
            field: "p1/entry1/phase2/body",
            ..BASIS
        },
        runs: old.runs,
    };
    let other_coordinates = Document {
        basis: Basis {
            coordinates: "other-writer",
            ..BASIS
        },
        runs: old.runs,
    };
    expect_plan(Some(&old), &[(row(0, 2), New)]);
    for doc in [&replaced, &other_phase, &other_coordinates] {
        expect_plan(Some(doc), &[(row(0, 2), UnconfirmedBasis)]);
    }
    for basis in [
        Basis { field: "", ..BASIS },
        Basis {
            field: " \t",
            ..BASIS
        },
        Basis {
            version: "",
            ..BASIS
        },
        Basis {
            coordinates: "",
            ..BASIS
        },
    ] {
        let doc = Document {
            basis,
            runs: old.runs,
        };
        expect_plan(
            Some(&doc),
            &[(
                Row {
                    basis: Some(basis),
                    ..row(0, 2)
                },
                UnconfirmedBasis,
            )],
        );
    }
    expect_plan(
        None,
        &[
            (row(0, 2), Outcome::DocumentHeld),
            (row(1, 1), Outcome::DocumentHeld),
        ],
    );
    expect_plan(Some(&old), &[]);
}

#[test]
fn long_reversed_chain_has_no_surviving_member() {
    const N: usize = 16_384;
    let runs = vec![("a", Writable); N + 1];
    let doc = Document {
        basis: BASIS,
        runs: &runs,
    };
    let rows: Vec<_> = (0..N as i64).rev().map(|i| row(i, i + 2)).collect();
    let outcomes = plan(Some(&doc), &rows);
    assert_eq!(outcomes.len(), N);
    assert!(outcomes.iter().all(|o| *o == Overlap));
}
