use super::{plan, Coverage, Document, Outcome, Row, Version};
use Coverage::{Excluded, Marked, Writable};
use Outcome::{Empty, FillUnmarked, FullyCovered, InvalidRange, New, Overlap, UnconfirmedBasis};

const DOC: Document<'static> = Document {
    field: "p1/entry1/phase1/body",
    coordinates: "writer-text-utf16",
    version_id: Some("v1"),
    content_digest: None,
    runs: &[("x", Writable)],
};

fn row(from: i64, to: i64) -> Row<'static> {
    Row {
        field: Some(DOC.field),
        coordinates: Some(DOC.coordinates),
        version: DOC.version_id.map(Version::Id),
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
        ..DOC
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
        runs: &[("a😀bc", Writable)],
        ..DOC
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
        runs: &[("abcdefghijkl", Writable)],
        ..DOC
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
        runs: &[("abcd", Writable)],
        ..DOC
    };
    let bad_attrs = Row {
        attributes_compatible: false,
        ..row(2, 3)
    };
    expect_plan(
        Some(&doc),
        &[
            (row(0, 2), New),
            (bad_attrs, Overlap),
            (row(2, 3), Overlap),
            (row(3, 4), New),
        ],
    );
    let unknown = Row {
        field: None,
        version: None,
        coordinates: None,
        ..row(1, 2)
    };
    for unconfirmed in [
        unknown,
        Row {
            field: Some(DOC.field),
            ..unknown
        },
        Row {
            version: Some(Version::Id("v1")),
            ..unknown
        },
        Row {
            coordinates: Some(DOC.coordinates),
            ..unknown
        },
        Row {
            version: Some(Version::Id("")),
            ..row(1, 2)
        },
        Row {
            coordinates: Some(""),
            ..row(1, 2)
        },
    ] {
        expect_plan(
            Some(&doc),
            &[
                (unconfirmed, UnconfirmedBasis),
                (row(0, 2), UnconfirmedBasis),
                (bad_attrs, Overlap),
                (row(2, 3), Overlap), // 同じ座標で確認できた重複は残す
                (row(3, 4), UnconfirmedBasis),
                (row(2, 2), Empty),
                (row(5, 6), InvalidRange),
            ],
        );
    }
}

#[test]
fn incompatible_attributes_yield_to_uncertainty_but_not_to_coverage() {
    let doc = Document {
        runs: &[("ab", Excluded)],
        ..DOC
    };
    let bad = Row {
        attributes_compatible: false,
        ..row(0, 1)
    };
    let incompatible = Outcome::IncompatibleAttributes;
    expect_plan(Some(&doc), &[(bad, incompatible)]);
    for (uncertain, adjacent_result) in [
        (Row { field: None, ..bad }, incompatible),
        (
            Row {
                version: None,
                ..bad
            },
            UnconfirmedBasis,
        ),
    ] {
        expect_plan(
            Some(&doc),
            &[
                (uncertain, UnconfirmedBasis),
                (bad, UnconfirmedBasis),
                (
                    Row {
                        from: 1,
                        to: 2,
                        ..bad
                    },
                    adjacent_result,
                ),
                (Row { to: 0, ..bad }, incompatible),
            ],
        );
    }
}

#[test]
fn basis_decision_table_limits_the_effect_on_target_rows() {
    use Outcome::UnconfirmedBasis as Held;
    // (行自身, 交差する対象, 隣接・離隔した対象)。各軸の順は同じ・違う・不明。
    let target = (Overlap, Overlap, New);
    let other = (Held, New, New);
    let local = (Held, Held, New);
    let global = (Held, Held, Held);
    // 欄ごとに一段、版ごとに一列、各配列の中は座標方式。
    let table = [
        [[target, global, global], [other; 3], [global; 3]],
        [[other; 3]; 3],
        [[local, global, global], [other; 3], [global; 3]],
    ];
    let doc = Document {
        content_digest: Some("d1"),
        runs: &[("abcdefg", Writable)],
        ..DOC
    };
    for (field_idx, field) in [
        (0, Some(doc.field)),
        (1, Some("other")),
        (2, None),
        (2, Some(" ")),
    ] {
        for (version_idx, version) in [
            (0, Some(Version::Id("v1"))),
            (0, Some(Version::Digest("d1"))),
            (1, Some(Version::Id("d1"))),
            (1, Some(Version::Digest("v1"))),
            (2, None),
        ] {
            for (coord_idx, coordinates) in [Some(doc.coordinates), Some("other"), None]
                .into_iter()
                .enumerate()
            {
                let (own, crossing, apart) = table[field_idx][version_idx][coord_idx];
                let candidate = Row {
                    field,
                    version,
                    coordinates,
                    ..row(2, 4)
                };
                for (from, to) in [(2, 4), (4, 2), (3, 3)] {
                    let empty = from == to;
                    let self_result = if own == Overlap && empty {
                        Empty
                    } else if own == Overlap && from > to {
                        InvalidRange
                    } else {
                        own
                    };
                    expect_plan(
                        Some(&doc),
                        &[
                            (
                                Row {
                                    from,
                                    to,
                                    ..candidate
                                },
                                self_result,
                            ),
                            (row(0, 2), if empty { New } else { apart }),
                            (row(2, 4), if empty { New } else { crossing }),
                            (row(4, 5), if empty { New } else { apart }),
                            (row(6, 7), if empty { New } else { apart }),
                            (row(3, 3), Empty),
                        ],
                    );
                }
            }
        }
    }
}

#[test]
fn multiple_unknown_fields_hold_only_intersecting_targets() {
    let doc = Document {
        runs: &[("abcdefgh", Writable)],
        ..DOC
    };
    let unknown = |from, to| {
        (
            Row {
                field: None,
                ..row(from, to)
            },
            UnconfirmedBasis,
        )
    };
    expect_plan(
        Some(&doc),
        &[
            unknown(6, 5),
            unknown(1, 3),
            unknown(2, 3),
            (row(0, 2), UnconfirmedBasis),
            (row(2, 3), UnconfirmedBasis),
            (row(3, 5), New),
            (row(5, 7), UnconfirmedBasis),
            (row(7, 8), New),
        ],
    );
}

#[test]
fn confirmed_overlap_takes_priority_over_local_or_global_uncertainty() {
    for version in [Some(Version::Id("v1")), None] {
        let unknown = Row {
            field: None,
            version,
            ..row(0, 1)
        };
        expect_plan(
            Some(&DOC),
            &[
                (row(0, 1), Overlap),
                (unknown, UnconfirmedBasis),
                (row(0, 1), Overlap),
            ],
        );
    }
}

#[test]
fn rows_after_a_beat_cannot_be_compared_across_coordinate_systems() {
    let counting = Document {
        runs: &[("b", Excluded), ("x", Writable)],
        ..DOC
    };
    let skipping = Document {
        coordinates: "skip-beats-utf16",
        ..DOC
    };
    let counted = row(1, 2);
    let skipped = Row {
        coordinates: Some(skipping.coordinates),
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
    let by_id = row(0, 1);
    let other_phase = Row {
        field: Some("p1/entry1/phase2/body"),
        ..by_id
    };
    expect_plan(Some(&DOC), &[(by_id, New), (other_phase, UnconfirmedBasis)]);
    let digest_doc = Document {
        version_id: None,
        content_digest: Some("digest-1"),
        ..DOC
    };
    let by_digest = Row {
        version: Some(Version::Digest("digest-1")),
        ..by_id
    };
    for (doc, target, version) in [
        (&DOC, by_id, Version::Id("v2")),
        (&digest_doc, by_digest, Version::Digest("digest-2")),
    ] {
        let other = Row {
            version: Some(version),
            ..target
        };
        for r in [
            other,
            Row {
                field: None,
                coordinates: None,
                ..other
            },
        ] {
            expect_plan(Some(doc), &[(target, New), (r, UnconfirmedBasis)]);
        }
    }
}

#[test]
fn unlinked_id_and_digest_do_not_prove_a_match_or_a_different_version() {
    for digest in ["digest-1", "v1"] {
        let digest_doc = Document {
            version_id: None,
            content_digest: Some(digest),
            ..DOC
        };
        let by_id = row(0, 1);
        let by_digest = Row {
            version: Some(Version::Digest(digest)),
            ..by_id
        };
        for (doc, target, unlinked) in [(&DOC, by_id, by_digest), (&digest_doc, by_digest, by_id)] {
            expect_plan(
                Some(doc),
                &[(target, UnconfirmedBasis), (unlinked, UnconfirmedBasis)],
            );
            expect_plan(
                Some(doc),
                &[
                    (target, UnconfirmedBasis),
                    (
                        Row {
                            from: 2,
                            to: 3,
                            ..unlinked
                        },
                        UnconfirmedBasis,
                    ),
                ],
            );
            expect_plan(Some(doc), &[(unlinked, UnconfirmedBasis)]);
            expect_plan(Some(doc), &[(target, New)]);
        }
    }
}

#[test]
fn verified_id_and_digest_share_boundaries_conflicts_and_coverage() {
    let doc = Document {
        content_digest: Some("digest-1"),
        runs: &[("x", Writable), ("😀", Marked)],
        ..DOC
    };
    let by_digest = Row {
        version: Some(Version::Digest("digest-1")),
        ..row(0, 1)
    };
    expect_plan(Some(&doc), &[(row(0, 1), Overlap), (by_digest, Overlap)]);
    expect_plan(
        Some(&doc),
        &[
            (row(0, 1), New),
            (
                Row {
                    from: 1,
                    to: 3,
                    ..by_digest
                },
                FullyCovered,
            ),
        ],
    );
}

#[test]
fn a_known_other_field_alone_rules_out_competition() {
    let other = Row {
        field: Some("p1/entry1/phase2/body"),
        version: None,
        coordinates: None,
        ..row(0, 1)
    };
    for version in [
        None,
        Some(Version::Id("v1")),
        Some(Version::Digest("digest-1")),
    ] {
        expect_plan(
            Some(&DOC),
            &[
                (row(0, 1), New),
                (Row { version, ..other }, UnconfirmedBasis),
            ],
        );
    }
}

#[test]
fn equal_lengths_or_identical_offsets_are_not_binding_evidence() {
    let old = Document {
        runs: &[("ab", Writable)],
        ..DOC
    };
    let replaced = Document {
        version_id: Some("v2"),
        runs: &[("cd", Writable)],
        ..DOC
    };
    let other_phase = Document {
        field: "p1/entry1/phase2/body",
        ..old
    };
    let other_coordinates = Document {
        coordinates: "other-writer",
        ..old
    };
    expect_plan(Some(&old), &[(row(0, 2), New)]);
    for doc in [&replaced, &other_phase, &other_coordinates] {
        expect_plan(Some(doc), &[(row(0, 2), UnconfirmedBasis)]);
    }
    for doc in [
        Document { field: "", ..old },
        Document {
            field: " \t",
            ..old
        },
        Document {
            version_id: Some(""),
            ..old
        },
        Document {
            version_id: None,
            ..old
        },
        Document {
            version_id: None,
            content_digest: Some(" "),
            ..old
        },
        Document {
            coordinates: "",
            ..old
        },
    ] {
        expect_plan(
            Some(&doc),
            &[(
                Row {
                    field: Some(doc.field),
                    version: doc
                        .version_id
                        .map(Version::Id)
                        .or_else(|| doc.content_digest.map(Version::Digest)),
                    coordinates: Some(doc.coordinates),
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
    let doc = Document { runs: &runs, ..DOC };
    let rows: Vec<_> = (0..N as i64).rev().map(|i| row(i, i + 2)).collect();
    let outcomes = plan(Some(&doc), &rows);
    assert_eq!(outcomes.len(), N);
    assert!(outcomes.iter().all(|o| *o == Overlap));
}
