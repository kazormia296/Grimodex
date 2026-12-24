use super::author_declaration_reconcile::{EventOutcome, EventResult};
use std::collections::{HashMap, HashSet};

/// 値なしと空文字だけを同一視し、それ以外はそのまま比べる。
pub fn same_text(a: Option<&str>, b: Option<&str>) -> bool {
    a.unwrap_or_default() == b.unwrap_or_default()
}

/// 呼び出し側で、出来事の題・メモを提案の現行版の題・メモと比べた結果。
pub struct PairText {
    pub event_id: String,
    pub proposal_id: String,
    pub title_same: bool,
    pub note_same: bool,
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct TextDiffCounts {
    pub same: usize,
    pub title_only: usize,
    pub note_only: usize,
    pub both: usize,
    pub outside: usize,
}

/// 同じと答えた提案のどれかで宣言欄が違えば、その欄に違いがある出来事として数える。
pub fn count_text_differences(events: &[EventResult], pairs: &[PairText]) -> TextDiffCounts {
    let mut by_pair = HashMap::new();
    for pair in pairs {
        let (title, note) = by_pair
            .entry((&pair.event_id, &pair.proposal_id))
            .or_insert((false, false));
        *title |= !pair.title_same;
        *note |= !pair.note_same;
    }

    let mut counts = TextDiffCounts::default();
    for event in events {
        let EventOutcome::Matched {
            proposal_ids,
            declared,
            ..
        } = &event.outcome
        else {
            continue;
        };
        let mut found = false;
        let mut title_diff = false;
        let mut note_diff = false;
        for id in proposal_ids {
            if let Some(&(title, note)) = by_pair.get(&(&event.event_id, id)) {
                found = true;
                title_diff |= declared.title && title;
                note_diff |= declared.note && note;
            }
        }
        if !found || (!declared.title && !declared.note) {
            counts.outside += 1;
            continue;
        }
        match (title_diff, note_diff) {
            (false, false) => counts.same += 1,
            (true, false) => counts.title_only += 1,
            (false, true) => counts.note_only += 1,
            (true, true) => counts.both += 1,
        }
    }
    counts
}

#[derive(Debug, Default, Eq, PartialEq)]
pub struct ComparedCounts {
    pub title_compared: usize,
    pub note_compared: usize,
}

pub fn count_compared(events: &[EventResult], pairs: &[PairText]) -> ComparedCounts {
    let usable: HashSet<_> = pairs
        .iter()
        .map(|p| (&p.event_id, &p.proposal_id))
        .collect();
    let mut counts = ComparedCounts::default();
    for event in events {
        let EventOutcome::Matched {
            proposal_ids,
            declared,
            ..
        } = &event.outcome
        else {
            continue;
        };
        if proposal_ids
            .iter()
            .any(|id| usable.contains(&(&event.event_id, id)))
        {
            counts.title_compared += usize::from(declared.title);
            counts.note_compared += usize::from(declared.note);
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::super::author_declaration_reconcile::DeclaredFields;
    use super::*;

    #[test]
    fn missing_and_empty_are_equivalent_and_other_text_is_exact() {
        let cases = [
            (None, None, true),
            (None, Some(""), true),
            (Some(""), None, true),
            (Some("a"), None, false),
            (Some("a"), Some("a"), true),
            (Some("a"), Some("a "), false),
            (Some("Ａ"), Some("A"), false),
            (Some("新しいイベント"), Some("王の死"), false),
            (Some("新しいイベント"), Some("新しいイベント"), true),
            (Some("New event"), None, false),
            (Some("a"), Some("a\n"), false),
            (Some("é"), Some("e\u{301}"), false),
            (Some("が"), Some("か\u{3099}"), false),
        ];
        let failures: Vec<_> = cases
            .into_iter()
            .filter(|&(a, b, expected)| same_text(a, b) != expected)
            .collect();
        assert!(failures.is_empty(), "{failures:?}");
    }

    const BOTH: DeclaredFields = DeclaredFields {
        title: true,
        note: true,
    };
    const TITLE: DeclaredFields = DeclaredFields {
        title: true,
        note: false,
    };
    const NOTE: DeclaredFields = DeclaredFields {
        title: false,
        note: true,
    };

    fn matched(id: &str, declared: DeclaredFields, proposals: &[&str]) -> EventResult {
        EventResult {
            event_id: id.into(),
            outcome: EventOutcome::Matched {
                proposal_ids: proposals.iter().map(|&id| id.into()).collect(),
                declared,
                extraction_confirmed: true,
            },
        }
    }

    fn pair(event: &str, proposal: &str, title_same: bool, note_same: bool) -> PairText {
        PairText {
            event_id: event.into(),
            proposal_id: proposal.into(),
            title_same,
            note_same,
        }
    }

    fn examples() -> (Vec<EventResult>, Vec<PairText>) {
        let events = vec![
            matched("E1", BOTH, &["P1"]),
            matched("E2", BOTH, &["P2"]),
            matched("E3", BOTH, &["P3"]),
            matched("E4", BOTH, &["P4"]),
            matched("E5", BOTH, &["P5a", "P5b"]),
            matched("E6", BOTH, &["P6a", "P6b"]),
            EventResult {
                event_id: "E7".into(),
                outcome: EventOutcome::NotCounted,
            },
            matched("E8", BOTH, &["P8"]),
            matched("E9", BOTH, &["P9a"]),
            matched("E10", NOTE, &["P10"]),
            matched("E11", TITLE, &["P11"]),
            matched("E12", TITLE, &["P12"]),
            matched("E13", DeclaredFields::default(), &["P13"]),
            matched("E14", TITLE, &["P14a", "P14b"]),
            matched("E15", BOTH, &["P15a"]),
        ];
        let pairs = vec![
            pair("E1", "P1", true, true),
            pair("E2", "P2", false, true),
            pair("E3", "P3", true, false),
            pair("E4", "P4", false, false),
            pair("E5", "P5a", true, true),
            pair("E5", "P5b", false, true),
            pair("E6", "P6a", true, false),
            pair("E6", "P6b", false, true),
            pair("E7", "P7", false, false),
            pair("E9", "P9a", true, true),
            pair("E9", "P9b", false, false),
            pair("E10", "P10", false, true),
            pair("E11", "P11", true, false),
            pair("E12", "P12", false, false),
            pair("E13", "P13", true, true),
            pair("E14", "P14a", true, false),
            pair("E14", "P14b", false, true),
            pair("E15", "P15b", true, true),
        ];
        (events, pairs)
    }

    #[test]
    fn classifies_each_event_by_declared_fields_across_matched_proposals() {
        let (events, pairs) = examples();
        let mut failures = Vec::new();
        for event in &events {
            let mut expected = TextDiffCounts::default();
            match event.event_id.as_str() {
                "E1" | "E9" | "E10" | "E11" => expected.same = 1,
                "E2" | "E5" | "E12" | "E14" => expected.title_only = 1,
                "E3" => expected.note_only = 1,
                "E4" | "E6" => expected.both = 1,
                "E7" => {}
                "E8" | "E13" | "E15" => expected.outside = 1,
                id => panic!("unexpected event: {id}"),
            }
            let (title_compared, note_compared) = match event.event_id.as_str() {
                "E7" | "E8" | "E13" | "E15" => (0, 0),
                "E10" => (0, 1),
                "E11" | "E12" | "E14" => (1, 0),
                _ => (1, 1),
            };
            let one = std::slice::from_ref(event);
            let actual = (
                count_text_differences(one, &pairs),
                count_compared(one, &pairs),
            );
            let expected = (
                expected,
                ComparedCounts {
                    title_compared,
                    note_compared,
                },
            );
            if actual != expected {
                failures.push((&event.event_id, actual, expected));
            }
        }
        assert!(failures.is_empty(), "{failures:?}");
    }

    #[test]
    fn counts_each_matched_event_once() {
        let (events, pairs) = examples();
        assert_eq!(
            count_text_differences(&events, &pairs),
            TextDiffCounts {
                same: 4,
                title_only: 4,
                note_only: 1,
                both: 2,
                outside: 3,
            }
        );
        assert_eq!(
            count_compared(&events, &pairs),
            ComparedCounts {
                title_compared: 10,
                note_compared: 8,
            }
        );
    }

    #[test]
    fn counts_a_matched_note_difference_even_when_extraction_is_unconfirmed() {
        let events = [EventResult {
            event_id: "event".into(),
            outcome: EventOutcome::Matched {
                proposal_ids: vec!["missing".into(), "proposal".into()],
                declared: NOTE,
                extraction_confirmed: false,
            },
        }];
        let pairs = [pair("event", "proposal", false, false)];
        assert_eq!(
            count_text_differences(&events, &pairs),
            TextDiffCounts {
                note_only: 1,
                ..Default::default()
            }
        );
    }

    #[test]
    fn pairs_for_other_events_or_proposals_leave_event_outside() {
        let events = [matched("event", BOTH, &["proposal"])];
        let pairs = [
            pair("other", "proposal", true, true),
            pair("event", "other", false, false),
        ];
        assert_eq!(
            count_text_differences(&events, &pairs),
            TextDiffCounts {
                outside: 1,
                ..Default::default()
            }
        );
    }

    #[test]
    fn empty_input_has_zero_counts() {
        assert_eq!(count_text_differences(&[], &[]), TextDiffCounts::default());
        assert_eq!(count_compared(&[], &[]), ComparedCounts::default());
    }
}
