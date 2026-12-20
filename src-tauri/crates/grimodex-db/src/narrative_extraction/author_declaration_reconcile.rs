//! DB・IPC・保存・送信を持たない、読むだけの照合の純関数。
//! 手作成の判定、欄の印、場面の抽出状況は呼ぶ側が用意する。

use std::collections::HashMap;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HandMadeVerdict {
    HandMade,
    NotHandMade,
    Undeterminable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FieldMark {
    AuthorChanged,
    NotChanged,
    Undeterminable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NotConfirmedReason {
    SceneNotInScope,
    RunNotCompleted,
    SceneNotInSnapshot,
    BodyVersionMismatch,
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExtractionStatus {
    Confirmed,
    NotConfirmed(NotConfirmedReason),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SceneInput {
    pub scene_id: String,
    pub extraction: ExtractionStatus,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuthorEventInput {
    pub event_id: String,
    pub hand_made: HandMadeVerdict,
    pub title: FieldMark,
    pub note: FieldMark,
    pub scene_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProposalState {
    Unreviewed,
    Approved,
    Rejected,
    Held,
    Deferred,
    Other,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalInput {
    pub proposal_id: String,
    pub state: ProposalState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PairRelation {
    Same,
    Different,
    Candidate,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairInput {
    pub proposal_id: String,
    pub event_id: String,
    pub relation: PairRelation,
}

/// どの実行の提案を含めるかは呼ぶ側が決める。照合では実行を問わない。
/// 候補の組には、今の提案カードが答えを受け付ける提案のものだけを入れる。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkInput {
    /// 同じ場面 id は 1 行にする（重複があれば先頭の行を使う）。
    pub scenes: Vec<SceneInput>,
    pub events: Vec<AuthorEventInput>,
    pub proposals: Vec<ProposalInput>,
    pub pairs: Vec<PairInput>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DeclaredFields {
    pub title: bool,
    pub note: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NotComparableReason {
    Scene(NotConfirmedReason),
    NoBoundScene,
}

impl NotComparableReason {
    pub fn all() -> [Self; 6] {
        use NotConfirmedReason::*;
        [
            Self::Scene(SceneNotInScope),
            Self::Scene(RunNotCompleted),
            Self::Scene(SceneNotInSnapshot),
            Self::Scene(BodyVersionMismatch),
            Self::Scene(Unknown),
            Self::NoBoundScene,
        ]
    }
}

/// 出来事の「判定不能」（手作成かを判定できない）と「比べられない」（抽出が確かめられない）は別の区分。
/// 「宣言に数えない」と「欄が判定不能」も別の区分。
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EventOutcome {
    NotHandMade,
    Undeterminable,
    NotCounted,
    FieldsUndeterminable,
    Matched {
        proposal_ids: Vec<String>,
        declared: DeclaredFields,
        extraction_confirmed: bool,
    },
    CandidatePending {
        proposal_ids: Vec<String>,
    },
    NotComparable {
        reason: NotComparableReason,
    },
    DeclarationOnly {
        declared: DeclaredFields,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventResult {
    pub event_id: String,
    pub outcome: EventOutcome,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProposalOutcome {
    Matched,
    SameAsUncountedEvent,
    /// 相手の出来事の結果は問わない。
    CandidatePending,
    ExtractionOnly,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalResult {
    pub proposal_id: String,
    pub state: ProposalState,
    pub outcome: ProposalOutcome,
}

/// 評価の数は出来事側（特に `matched_confirmed` と `declaration_only`）だけから取る。
/// 提案側の件数は参考。
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ReconcileCounts {
    pub not_hand_made: usize,
    pub undeterminable: usize,
    pub not_counted: usize,
    pub fields_undeterminable: usize,
    pub matched_confirmed: usize,
    pub matched_not_confirmed: usize,
    pub candidate_pending: usize,
    pub not_comparable: usize,
    pub not_comparable_by_reason: Vec<(NotComparableReason, usize)>,
    pub declaration_only: usize,
    pub proposals_matched: usize,
    pub proposals_same_as_uncounted: usize,
    pub proposals_candidate_pending: usize,
    pub proposals_extraction_only: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkReconciliation {
    pub events: Vec<EventResult>,
    pub proposals: Vec<ProposalResult>,
    pub counts: ReconcileCounts,
}

#[derive(Default)]
struct EventLinks<'a> {
    same: Vec<&'a str>,
    candidates: Vec<&'a str>,
}

fn event_links(input: &WorkInput) -> HashMap<&str, EventLinks<'_>> {
    use PairRelation::*;
    let mut by_proposal: HashMap<&str, HashMap<&str, PairRelation>> = HashMap::new();
    for pair in &input.pairs {
        let relations = by_proposal.entry(&pair.proposal_id).or_default();
        let current = relations.entry(&pair.event_id).or_insert(pair.relation);
        *current = match (*current, pair.relation) {
            (Same, _) | (_, Same) => Same,
            (Different, _) | (_, Different) => Different,
            _ => Candidate,
        };
    }

    // 提案の初出順に一度だけ組を取り出す。出来事側も入力にある id だけを参照する。
    let mut links: HashMap<&str, EventLinks> = HashMap::new();
    for proposal in &input.proposals {
        let id = proposal.proposal_id.as_str();
        let Some(relations) = by_proposal.remove(id) else {
            continue;
        };
        for (event_id, relation) in relations {
            let partners = links.entry(event_id).or_default();
            match relation {
                Same => partners.same.push(id),
                Candidate => partners.candidates.push(id),
                Different => {}
            }
        }
    }
    links
}

fn first_unconfirmed(
    scene_ids: &[String],
    scenes: &HashMap<&str, ExtractionStatus>,
) -> Option<NotComparableReason> {
    use NotComparableReason::{NoBoundScene, Scene};
    if scene_ids.is_empty() {
        return Some(NoBoundScene);
    }
    scene_ids
        .iter()
        .find_map(|id| match scenes.get(id.as_str()) {
            Some(ExtractionStatus::Confirmed) => None,
            Some(ExtractionStatus::NotConfirmed(reason)) => Some(Scene(*reason)),
            None => Some(Scene(NotConfirmedReason::Unknown)),
        })
}

fn event_outcome(
    event: &AuthorEventInput,
    links: &EventLinks,
    scenes: &HashMap<&str, ExtractionStatus>,
) -> EventOutcome {
    use EventOutcome::*;
    match event.hand_made {
        HandMadeVerdict::NotHandMade => return NotHandMade,
        HandMadeVerdict::Undeterminable => return Undeterminable,
        HandMadeVerdict::HandMade => {}
    }
    let declared = DeclaredFields {
        title: event.title == FieldMark::AuthorChanged,
        note: event.note == FieldMark::AuthorChanged,
    };
    if !declared.title && !declared.note {
        return if event.title == FieldMark::Undeterminable
            || event.note == FieldMark::Undeterminable
        {
            FieldsUndeterminable
        } else {
            NotCounted
        };
    }
    let reason = first_unconfirmed(&event.scene_ids, scenes);
    if !links.same.is_empty() {
        return Matched {
            proposal_ids: links.same.iter().map(|&id| id.to_owned()).collect(),
            declared,
            extraction_confirmed: reason.is_none(),
        };
    }
    if !links.candidates.is_empty() {
        return CandidatePending {
            proposal_ids: links.candidates.iter().map(|&id| id.to_owned()).collect(),
        };
    }
    if let Some(reason) = reason {
        return NotComparable { reason };
    }
    DeclarationOnly { declared }
}

fn count_results(events: &[EventResult], proposals: &[ProposalResult]) -> ReconcileCounts {
    use EventOutcome::*;
    let mut counts = ReconcileCounts {
        not_comparable_by_reason: NotComparableReason::all().map(|reason| (reason, 0)).into(),
        ..Default::default()
    };
    for event in events {
        match event.outcome {
            NotHandMade => counts.not_hand_made += 1,
            Undeterminable => counts.undeterminable += 1,
            NotCounted => counts.not_counted += 1,
            FieldsUndeterminable => counts.fields_undeterminable += 1,
            Matched {
                extraction_confirmed: true,
                ..
            } => counts.matched_confirmed += 1,
            Matched {
                extraction_confirmed: false,
                ..
            } => counts.matched_not_confirmed += 1,
            CandidatePending { .. } => counts.candidate_pending += 1,
            NotComparable { reason } => {
                counts.not_comparable += 1;
                if let Some((_, count)) = counts
                    .not_comparable_by_reason
                    .iter_mut()
                    .find(|(r, _)| *r == reason)
                {
                    *count += 1;
                }
            }
            DeclarationOnly { .. } => counts.declaration_only += 1,
        }
    }
    for proposal in proposals {
        match proposal.outcome {
            ProposalOutcome::Matched => counts.proposals_matched += 1,
            ProposalOutcome::SameAsUncountedEvent => counts.proposals_same_as_uncounted += 1,
            ProposalOutcome::CandidatePending => counts.proposals_candidate_pending += 1,
            ProposalOutcome::ExtractionOnly => counts.proposals_extraction_only += 1,
        }
    }
    counts
}

/// 作品全体で照合し、出来事と提案の各行に入力順で結果を返す。
/// 結び付いた場面があり、そのすべてで抽出が確かめられた時だけ「確かめられた」とする。
/// 候補は最大 3 件、引用の照合は新しい 2,000 件までなので、候補が無くても相手が無いとは限らない。
pub fn reconcile_work(input: &WorkInput) -> WorkReconciliation {
    use ProposalOutcome::*;
    let mut scenes = HashMap::new();
    for scene in &input.scenes {
        scenes
            .entry(scene.scene_id.as_str())
            .or_insert(scene.extraction);
    }
    let mut links = event_links(input);
    let mut outcomes = HashMap::new();
    let mut events = Vec::with_capacity(input.events.len());
    for event in &input.events {
        let partners = links.entry(&event.event_id).or_default();
        let outcome = event_outcome(event, partners, &scenes);
        for &id in &partners.same {
            let current = outcomes.entry(id).or_insert(SameAsUncountedEvent);
            if matches!(outcome, EventOutcome::Matched { .. }) {
                *current = Matched;
            } else if *current != Matched {
                *current = SameAsUncountedEvent;
            }
        }
        for &id in &partners.candidates {
            outcomes.entry(id).or_insert(CandidatePending);
        }
        events.push(EventResult {
            event_id: event.event_id.clone(),
            outcome,
        });
    }
    let proposals: Vec<_> = input
        .proposals
        .iter()
        .map(|proposal| ProposalResult {
            proposal_id: proposal.proposal_id.clone(),
            state: proposal.state,
            outcome: *outcomes
                .entry(&proposal.proposal_id)
                .or_insert(ExtractionOnly),
        })
        .collect();
    let counts = count_results(&events, &proposals);
    WorkReconciliation {
        events,
        proposals,
        counts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use EventOutcome::*;
    use ExtractionStatus::{Confirmed, NotConfirmed};
    use FieldMark::{AuthorChanged, NotChanged};
    use NotComparableReason::{NoBoundScene, Scene};
    use NotConfirmedReason::*;
    use PairRelation::{Candidate, Different, Same};
    use ProposalState::*;

    const TITLE: DeclaredFields = DeclaredFields {
        title: true,
        note: false,
    };
    const NOTE: DeclaredFields = DeclaredFields {
        title: false,
        note: true,
    };
    const BOTH: DeclaredFields = DeclaredFields {
        title: true,
        note: true,
    };

    fn scene(id: &str, extraction: ExtractionStatus) -> SceneInput {
        SceneInput {
            scene_id: id.into(),
            extraction,
        }
    }

    fn event(id: &str) -> AuthorEventInput {
        AuthorEventInput {
            event_id: id.into(),
            hand_made: HandMadeVerdict::HandMade,
            title: AuthorChanged,
            note: NotChanged,
            scene_ids: vec!["s1".into()],
        }
    }

    fn proposal(id: &str, state: ProposalState) -> ProposalInput {
        ProposalInput {
            proposal_id: id.into(),
            state,
        }
    }

    fn pair(proposal_id: &str, event_id: &str, relation: PairRelation) -> PairInput {
        PairInput {
            proposal_id: proposal_id.into(),
            event_id: event_id.into(),
            relation,
        }
    }

    fn base_input() -> WorkInput {
        WorkInput {
            scenes: vec![scene("s1", Confirmed)],
            events: vec![event("e1")],
            proposals: vec![proposal("p1", Unreviewed)],
            pairs: vec![],
        }
    }

    fn event_result(id: &str, outcome: EventOutcome) -> EventResult {
        EventResult {
            event_id: id.into(),
            outcome,
        }
    }

    fn proposal_result(id: &str, state: ProposalState, outcome: ProposalOutcome) -> ProposalResult {
        ProposalResult {
            proposal_id: id.into(),
            state,
            outcome,
        }
    }

    fn reason_counts(
        [scope, run, snapshot, version, unknown, unbound]: [usize; 6],
    ) -> Vec<(NotComparableReason, usize)> {
        vec![
            (Scene(SceneNotInScope), scope),
            (Scene(RunNotCompleted), run),
            (Scene(SceneNotInSnapshot), snapshot),
            (Scene(BodyVersionMismatch), version),
            (Scene(Unknown), unknown),
            (NoBoundScene, unbound),
        ]
    }

    fn title_match(extraction_confirmed: bool) -> EventOutcome {
        Matched {
            proposal_ids: vec!["p1".into()],
            declared: TITLE,
            extraction_confirmed,
        }
    }

    #[test]
    fn only_author_changed_fields_are_declared_even_when_the_other_mark_is_unknown() {
        for (title, note, declared) in [
            (AuthorChanged, NotChanged, TITLE),
            (NotChanged, AuthorChanged, NOTE),
            (AuthorChanged, AuthorChanged, BOTH),
            (AuthorChanged, FieldMark::Undeterminable, TITLE),
            (FieldMark::Undeterminable, AuthorChanged, NOTE),
        ] {
            let mut input = base_input();
            input.events[0].title = title;
            input.events[0].note = note;
            assert_eq!(
                reconcile_work(&input).events[0].outcome,
                DeclarationOnly { declared }
            );
        }
    }

    #[test]
    fn the_hand_made_verdict_precedes_field_marks_pairs_and_scene_status() {
        let mut input = base_input();
        input.pairs = vec![pair("p1", "e1", Same)];
        input.scenes[0].extraction = NotConfirmed(RunNotCompleted);
        for (verdict, expected) in [
            (HandMadeVerdict::NotHandMade, NotHandMade),
            (HandMadeVerdict::Undeterminable, Undeterminable),
        ] {
            input.events[0].hand_made = verdict;
            for mark in [AuthorChanged, NotChanged, FieldMark::Undeterminable] {
                input.events[0].title = mark;
                let result = reconcile_work(&input);
                assert_eq!(result.events[0].outcome, expected);
                assert_eq!(
                    result.proposals[0].outcome,
                    ProposalOutcome::SameAsUncountedEvent
                );
            }
        }
    }

    #[test]
    fn unchanged_and_unknown_fields_stay_distinct_even_with_a_same_pair() {
        let mut input = base_input();
        input.pairs = vec![pair("p1", "e1", Same)];
        let unknown = FieldMark::Undeterminable;
        for (title, note, expected) in [
            (NotChanged, NotChanged, NotCounted),
            (unknown, unknown, FieldsUndeterminable),
            (NotChanged, unknown, FieldsUndeterminable),
            (unknown, NotChanged, FieldsUndeterminable),
        ] {
            input.events[0].title = title;
            input.events[0].note = note;
            let result = reconcile_work(&input);
            assert_eq!(result.events[0].outcome, expected);
            assert_eq!(
                result.proposals[0].outcome,
                ProposalOutcome::SameAsUncountedEvent
            );
        }
    }

    #[test]
    fn an_undetermined_origin_is_distinct_from_an_unconfirmed_scene() {
        let mut input = base_input();
        input.events[0].hand_made = HandMadeVerdict::Undeterminable;
        assert_eq!(reconcile_work(&input).events[0].outcome, Undeterminable);
        input.events[0].hand_made = HandMadeVerdict::HandMade;
        input.scenes[0].extraction = NotConfirmed(Unknown);
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: Scene(Unknown)
            }
        );
    }

    #[test]
    fn unconfirmed_missing_and_unbound_scenes_have_specific_reasons() {
        let mut input = base_input();
        for reason in [
            SceneNotInScope,
            RunNotCompleted,
            SceneNotInSnapshot,
            BodyVersionMismatch,
            Unknown,
        ] {
            input.scenes[0].extraction = NotConfirmed(reason);
            assert_eq!(
                reconcile_work(&input).events[0].outcome,
                NotComparable {
                    reason: Scene(reason)
                }
            );
        }
        input.scenes.clear();
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: Scene(Unknown)
            }
        );
        input.events[0].scene_ids.clear();
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: NoBoundScene
            }
        );
        input.pairs = vec![pair("p1", "e1", Same)];
        assert_eq!(reconcile_work(&input).events[0].outcome, title_match(false));
    }

    #[test]
    fn the_first_row_for_a_duplicate_scene_id_determines_extraction_status() {
        let mut input = base_input();
        input
            .scenes
            .push(scene("s1", NotConfirmed(RunNotCompleted)));
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            DeclarationOnly { declared: TITLE }
        );
        input.scenes.reverse();
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: Scene(RunNotCompleted)
            }
        );
    }

    #[test]
    fn the_first_unconfirmed_scene_in_binding_order_supplies_the_reason() {
        let mut input = base_input();
        input
            .scenes
            .push(scene("s2", NotConfirmed(RunNotCompleted)));
        input.events[0].scene_ids.push("s2".into());
        for _ in 0..2 {
            assert_eq!(
                reconcile_work(&input).events[0].outcome,
                NotComparable {
                    reason: Scene(RunNotCompleted)
                }
            );
            input.events[0].scene_ids.reverse();
        }
        input.scenes[0].extraction = NotConfirmed(SceneNotInScope);
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: Scene(SceneNotInScope)
            }
        );
        input.events[0].scene_ids.reverse();
        assert_eq!(
            reconcile_work(&input).events[0].outcome,
            NotComparable {
                reason: Scene(RunNotCompleted)
            }
        );
    }

    #[test]
    fn all_bound_scenes_must_be_confirmed_for_a_confirmed_match_or_a_single_declaration() {
        let mut input = base_input();
        input
            .scenes
            .push(scene("s2", NotConfirmed(SceneNotInSnapshot)));
        input.events[0].scene_ids.push("s2".into());
        input.pairs = vec![pair("p1", "e1", Same)];
        let partial = reconcile_work(&input);
        assert_eq!(partial.events[0].outcome, title_match(false));
        assert_eq!(partial.counts.matched_not_confirmed, 1);
        assert_eq!(partial.counts.matched_confirmed, 0);
        input.scenes[1].extraction = Confirmed;
        let complete = reconcile_work(&input);
        assert_eq!(complete.events[0].outcome, title_match(true));
        assert_eq!(complete.counts.matched_not_confirmed, 0);
        assert_eq!(complete.counts.matched_confirmed, 1);
        input.pairs.clear();
        let result = reconcile_work(&input);
        assert_eq!(
            result.events,
            [event_result("e1", DeclarationOnly { declared: TITLE })]
        );
        assert_eq!(result.counts.declaration_only, 1);
    }

    #[test]
    fn same_and_candidate_precede_unconfirmed_scenes_but_different_does_not() {
        let mut input = base_input();
        input.scenes[0].extraction = NotConfirmed(BodyVersionMismatch);
        for (relation, expected, proposal_outcome) in [
            (Same, title_match(false), ProposalOutcome::Matched),
            (
                Candidate,
                CandidatePending {
                    proposal_ids: vec!["p1".into()],
                },
                ProposalOutcome::CandidatePending,
            ),
            (
                Different,
                NotComparable {
                    reason: Scene(BodyVersionMismatch),
                },
                ProposalOutcome::ExtractionOnly,
            ),
        ] {
            input.pairs = vec![pair("p1", "e1", relation)];
            let result = reconcile_work(&input);
            assert_eq!(result.events[0].outcome, expected);
            assert_eq!(result.proposals[0].outcome, proposal_outcome);
        }
    }

    #[test]
    fn conflicting_answers_prefer_same_then_different_then_candidate_in_either_order() {
        let mut input = base_input();
        for (first, second, expected, proposal_outcome) in [
            (Same, Different, title_match(true), ProposalOutcome::Matched),
            (
                Different,
                Candidate,
                DeclarationOnly { declared: TITLE },
                ProposalOutcome::ExtractionOnly,
            ),
            (Same, Candidate, title_match(true), ProposalOutcome::Matched),
        ] {
            input.pairs = vec![pair("p1", "e1", first), pair("p1", "e1", second)];
            for _ in 0..2 {
                let result = reconcile_work(&input);
                assert_eq!(result.events[0].outcome, expected);
                assert_eq!(result.proposals[0].outcome, proposal_outcome);
                input.pairs.reverse();
            }
        }
    }

    #[test]
    fn pairs_with_an_absent_partner_affect_neither_side() {
        let mut input = base_input();
        for relation in [Same, Candidate, Different] {
            input.pairs = vec![pair("p2", "e1", relation), pair("p1", "e2", relation)];
            let result = reconcile_work(&input);
            assert_eq!(
                result.events[0].outcome,
                DeclarationOnly { declared: TITLE }
            );
            assert_eq!(result.proposals[0].outcome, ProposalOutcome::ExtractionOnly);
        }
    }

    #[test]
    fn a_same_pair_beats_candidates_with_other_partners_on_both_sides() {
        let mut input = base_input();
        input.events.push(event("e2"));
        input.proposals.push(proposal("p2", Other));
        input.pairs = vec![
            pair("p2", "e1", Candidate),
            pair("p1", "e1", Same),
            pair("p1", "e2", Candidate),
        ];
        let result = reconcile_work(&input);
        assert_eq!(result.events[0].outcome, title_match(true));
        assert_eq!(
            result.events[1].outcome,
            CandidatePending {
                proposal_ids: vec!["p1".into()]
            }
        );
        assert_eq!(
            result.proposals,
            [
                proposal_result("p1", Unreviewed, ProposalOutcome::Matched),
                proposal_result("p2", Other, ProposalOutcome::CandidatePending),
            ]
        );
    }

    fn assert_uncounted_same_precedes_candidate_in_either_event_order(verdict: HandMadeVerdict) {
        let mut input = base_input();
        input.events[0].hand_made = verdict;
        input.events[0].title = NotChanged;
        input.events.insert(0, event("e2"));
        input.pairs = vec![pair("p1", "e2", Candidate), pair("p1", "e1", Same)];
        for _ in 0..2 {
            assert_eq!(
                reconcile_work(&input).proposals[0].outcome,
                ProposalOutcome::SameAsUncountedEvent
            );
            input.events.reverse();
        }
    }

    #[test]
    fn an_unchanged_same_partner_beats_a_candidate_in_either_event_order() {
        assert_uncounted_same_precedes_candidate_in_either_event_order(HandMadeVerdict::HandMade);
    }

    #[test]
    fn a_non_hand_made_same_partner_beats_a_candidate_in_either_event_order() {
        assert_uncounted_same_precedes_candidate_in_either_event_order(
            HandMadeVerdict::NotHandMade,
        );
    }

    #[test]
    fn a_same_partner_of_unknown_origin_beats_a_candidate_in_either_event_order() {
        assert_uncounted_same_precedes_candidate_in_either_event_order(
            HandMadeVerdict::Undeterminable,
        );
    }

    #[test]
    fn a_proposal_stays_pending_even_when_its_candidate_is_not_hand_made_or_not_counted() {
        let mut input = base_input();
        input.pairs = vec![pair("p1", "e1", Candidate)];
        for (verdict, title, expected) in [
            (HandMadeVerdict::NotHandMade, AuthorChanged, NotHandMade),
            (HandMadeVerdict::HandMade, NotChanged, NotCounted),
        ] {
            input.events[0].hand_made = verdict;
            input.events[0].title = title;
            let result = reconcile_work(&input);
            assert_eq!(result.events[0].outcome, expected);
            assert_eq!(
                result.proposals[0].outcome,
                ProposalOutcome::CandidatePending
            );
        }
    }

    #[test]
    fn an_uncounted_same_partner_precedes_candidates_even_for_other_proposal_states() {
        let mut input = base_input();
        input.proposals[0].state = Other;
        input.events[0].title = NotChanged;
        input.events.push(event("e2"));
        input.pairs = vec![pair("p1", "e2", Candidate), pair("p1", "e1", Same)];
        assert_eq!(
            reconcile_work(&input).proposals,
            [proposal_result(
                "p1",
                Other,
                ProposalOutcome::SameAsUncountedEvent
            )]
        );
        input.pairs.push(pair("p1", "e2", Same));
        assert_eq!(
            reconcile_work(&input).proposals,
            [proposal_result("p1", Other, ProposalOutcome::Matched)]
        );
    }

    #[test]
    fn duplicate_event_rows_keep_individual_outcomes_and_any_match_counts_for_the_proposal() {
        let mut input = base_input();
        input.events.push(AuthorEventInput {
            title: NotChanged,
            ..event("e1")
        });
        input.pairs = vec![pair("p1", "e1", Same)];
        let mut expected = [
            event_result("e1", title_match(true)),
            event_result("e1", NotCounted),
        ];
        for _ in 0..2 {
            let result = reconcile_work(&input);
            assert_eq!(result.events, expected);
            assert_eq!(result.proposals[0].outcome, ProposalOutcome::Matched);
            input.events.reverse();
            expected.reverse();
        }
    }

    #[test]
    fn result_rows_keep_input_order_but_partner_ids_use_only_the_first_proposal_occurrence() {
        let mut input = base_input();
        input.events.insert(0, event("e2"));
        input.proposals = vec![
            proposal("p3", Other),
            proposal("p1", Approved),
            proposal("p3", Deferred),
            proposal("p2", Held),
        ];
        for id in ["p2", "p1", "p3", "p1"] {
            input.pairs.push(pair(id, "e1", Same));
            input.pairs.push(pair(id, "e2", Candidate));
        }
        let result = reconcile_work(&input);
        let ids = vec!["p3".into(), "p1".into(), "p2".into()];
        assert_eq!(
            result.events,
            [
                event_result(
                    "e2",
                    CandidatePending {
                        proposal_ids: ids.clone()
                    }
                ),
                event_result(
                    "e1",
                    Matched {
                        proposal_ids: ids,
                        declared: TITLE,
                        extraction_confirmed: true
                    }
                ),
            ]
        );
        assert_eq!(
            result.proposals,
            [
                proposal_result("p3", Other, ProposalOutcome::Matched),
                proposal_result("p1", Approved, ProposalOutcome::Matched),
                proposal_result("p3", Deferred, ProposalOutcome::Matched),
                proposal_result("p2", Held, ProposalOutcome::Matched),
            ]
        );
        assert_eq!(result.counts.proposals_matched, 4);
    }

    #[test]
    fn empty_input_has_no_rows_and_six_zero_reason_counts() {
        let input = WorkInput {
            scenes: vec![],
            events: vec![],
            proposals: vec![],
            pairs: vec![],
        };
        assert_eq!(
            reconcile_work(&input),
            WorkReconciliation {
                events: vec![],
                proposals: vec![],
                counts: ReconcileCounts {
                    not_comparable_by_reason: reason_counts([0; 6]),
                    ..Default::default()
                },
            }
        );
    }

    #[test]
    fn counts_cover_every_outcome_and_partition_incomparable_events_by_reason() {
        let mut input = base_input();
        input.events.extend([
            AuthorEventInput {
                hand_made: HandMadeVerdict::NotHandMade,
                ..event("e2")
            },
            AuthorEventInput {
                hand_made: HandMadeVerdict::Undeterminable,
                ..event("e3")
            },
            AuthorEventInput {
                title: NotChanged,
                ..event("e4")
            },
            AuthorEventInput {
                title: FieldMark::Undeterminable,
                ..event("e5")
            },
            event("e6"),
            AuthorEventInput {
                scene_ids: vec![],
                ..event("e7")
            },
            event("e8"),
            AuthorEventInput {
                scene_ids: vec![],
                ..event("e9")
            },
            AuthorEventInput {
                scene_ids: vec!["missing".into()],
                ..event("e10")
            },
        ]);
        for (id, reason) in [
            ("s2", SceneNotInScope),
            ("s3", RunNotCompleted),
            ("s4", SceneNotInSnapshot),
            ("s5", BodyVersionMismatch),
            ("s6", Unknown),
        ] {
            input.scenes.push(scene(id, NotConfirmed(reason)));
            input.events.push(AuthorEventInput {
                scene_ids: vec![id.into()],
                ..event(id)
            });
        }
        input.proposals.extend([
            proposal("p2", Other),
            proposal("p3", Held),
            proposal("p4", Approved),
            proposal("p5", Deferred),
        ]);
        input.pairs = vec![
            pair("p1", "e6", Same),
            pair("p2", "e7", Same),
            pair("p3", "e2", Same),
            pair("p4", "e8", Candidate),
        ];
        let result = reconcile_work(&input);
        assert_eq!(
            result.counts,
            ReconcileCounts {
                not_hand_made: 1,
                undeterminable: 1,
                not_counted: 1,
                fields_undeterminable: 1,
                matched_confirmed: 1,
                matched_not_confirmed: 1,
                candidate_pending: 1,
                not_comparable: 7,
                not_comparable_by_reason: reason_counts([1, 1, 1, 1, 2, 1]),
                declaration_only: 1,
                proposals_matched: 2,
                proposals_same_as_uncounted: 1,
                proposals_candidate_pending: 1,
                proposals_extraction_only: 1,
            }
        );
        assert_eq!(
            result
                .counts
                .not_comparable_by_reason
                .iter()
                .map(|(_, count)| count)
                .sum::<usize>(),
            result.counts.not_comparable
        );
    }

    #[test]
    fn a_mixed_work_keeps_each_row_and_counts_events_separately_from_proposals() {
        let input = WorkInput {
            scenes: vec![
                scene("s1", Confirmed),
                scene("s2", Confirmed),
                scene("s3", NotConfirmed(BodyVersionMismatch)),
            ],
            events: vec![
                event("e7"),
                AuthorEventInput {
                    title: NotChanged,
                    note: AuthorChanged,
                    scene_ids: vec!["s2".into()],
                    ..event("e2")
                },
                event("e5"),
                AuthorEventInput {
                    scene_ids: vec!["s2".into(), "s3".into()],
                    ..event("e4")
                },
                AuthorEventInput {
                    hand_made: HandMadeVerdict::NotHandMade,
                    ..event("e3")
                },
                AuthorEventInput {
                    note: AuthorChanged,
                    scene_ids: vec!["s3".into()],
                    ..event("e6")
                },
                AuthorEventInput {
                    hand_made: HandMadeVerdict::Undeterminable,
                    ..event("e1")
                },
            ],
            proposals: vec![
                proposal("p4", Rejected),
                proposal("p2", Held),
                proposal("p1", Unreviewed),
                proposal("p3", Approved),
            ],
            pairs: vec![
                pair("p1", "e5", Candidate),
                pair("p4", "e7", Same),
                pair("p2", "e3", Same),
                pair("p3", "e2", Different),
                pair("p1", "e7", Candidate),
                pair("p4", "e6", Same),
            ],
        };
        assert_eq!(
            reconcile_work(&input),
            WorkReconciliation {
                events: vec![
                    event_result(
                        "e7",
                        Matched {
                            proposal_ids: vec!["p4".into()],
                            declared: TITLE,
                            extraction_confirmed: true
                        }
                    ),
                    event_result("e2", DeclarationOnly { declared: NOTE }),
                    event_result(
                        "e5",
                        CandidatePending {
                            proposal_ids: vec!["p1".into()]
                        }
                    ),
                    event_result(
                        "e4",
                        NotComparable {
                            reason: Scene(BodyVersionMismatch)
                        }
                    ),
                    event_result("e3", NotHandMade),
                    event_result(
                        "e6",
                        Matched {
                            proposal_ids: vec!["p4".into()],
                            declared: BOTH,
                            extraction_confirmed: false
                        }
                    ),
                    event_result("e1", Undeterminable),
                ],
                proposals: vec![
                    proposal_result("p4", Rejected, ProposalOutcome::Matched),
                    proposal_result("p2", Held, ProposalOutcome::SameAsUncountedEvent),
                    proposal_result("p1", Unreviewed, ProposalOutcome::CandidatePending),
                    proposal_result("p3", Approved, ProposalOutcome::ExtractionOnly),
                ],
                counts: ReconcileCounts {
                    not_hand_made: 1,
                    undeterminable: 1,
                    matched_confirmed: 1,
                    matched_not_confirmed: 1,
                    candidate_pending: 1,
                    not_comparable: 1,
                    not_comparable_by_reason: reason_counts([0, 0, 0, 1, 0, 0]),
                    declaration_only: 1,
                    proposals_matched: 1,
                    proposals_same_as_uncounted: 1,
                    proposals_candidate_pending: 1,
                    proposals_extraction_only: 1,
                    ..Default::default()
                },
            }
        );
    }
}
