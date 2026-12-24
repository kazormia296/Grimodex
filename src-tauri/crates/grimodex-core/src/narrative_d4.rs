use crate::contract_string::is_contract_non_empty;
use crate::narrative_ir::{
    integer_json_u64, object, reject_unknown, require, validation_error, NarrativeIrValidationError,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const D4_PLOT_THREAD_REVIEW_SCHEMA_ID: &str = "narrative.plot-thread.review";
pub const D4_REVIEW_SCHEMA_VERSION: &str = "1";
type Checked<T> = Result<T, NarrativeIrValidationError>;

fn invalid(path: &str) -> NarrativeIrValidationError {
    validation_error("invalid-d4-value", path)
}
fn read<T: DeserializeOwned>(v: &Value, path: &str) -> Checked<T> {
    T::deserialize(v).map_err(|_| invalid(path))
}
fn text(prefix: &str) -> impl Fn(&Value, &str) -> Checked<String> + '_ {
    move |v, path| {
        let s = v.as_str().ok_or_else(|| invalid(path))?;
        s.strip_prefix(prefix)
            .filter(|tail| is_contract_non_empty(tail))
            .map(|_| s.to_owned())
            .ok_or_else(|| invalid(path))
    }
}
fn refs(prefix: &str) -> impl Fn(&Value, &str) -> Checked<Vec<String>> + '_ {
    move |v, path| {
        let items = v
            .as_array()
            .filter(|a| !a.is_empty())
            .ok_or_else(|| invalid(path))?;
        items.iter().map(|item| text(prefix)(item, path)).collect()
    }
}
fn evidence_ids(v: &Value, path: &str) -> Checked<Vec<String>> {
    let ids = refs("")(v, path)?;
    let mut seen = HashSet::new();
    if ids.iter().any(|id| !seen.insert(id)) {
        return Err(validation_error("duplicate-d4-item", path));
    }
    Ok(ids)
}
fn choice<T: DeserializeOwned>(v: &Value, path: &str) -> Checked<T> {
    if v.is_string() {
        T::deserialize(v).map_err(|_| validation_error("unknown-d4-kind", path))
    } else if v.is_null() {
        read(v, path)
    } else {
        Err(invalid(path))
    }
}
macro_rules! choices {
    ($name:ident { $($case:ident),+ }) => {
        #[derive(Debug, PartialEq, Eq, serde::Deserialize)]
        #[serde(rename_all = "kebab-case")]
        pub enum $name { $($case),+ }
    };
}
choices!(Intent { CreateNewChosen });
choices!(Prominence {
    Primary,
    Supporting,
    Minor
});
choices!(PhaseType {
    Introduce,
    Develop,
    Turn,
    Climax,
    Resolve
});

// Keep each object's allowlist, required keys and typed fields in one declaration.
macro_rules! tagged {
    ($name:ident, $tag:literal, $($kind:literal => $case:ident {
        $($key:literal => $field:ident: $ty:ty = $parse:expr),*
    }),+) => {
        #[derive(Debug, PartialEq, Eq)]
        pub enum $name { $($case { $($field: $ty),* }),+ }
        impl $name {
            fn parse(v: &Value, path: &str) -> Checked<Self> {
                let obj = object(v, path)?;
                let tag = format!("{path}.{}", $tag);
                match require(obj, $tag, path)?.as_str().ok_or_else(|| invalid(&tag))? {
                    $($kind => {
                        reject_unknown(obj, &[$tag, $($key),*], path)?;
                        Ok(Self::$case { $($field: $parse(require(obj, $key, path)?, &format!("{path}.{}", $key))?),* })
                    })+
                    _ => Err(validation_error("unknown-d4-kind", tag)),
                }
            }
        }
    };
}
macro_rules! record {
    ($name:ident { $($key:literal => $field:ident: $ty:ty = $parse:expr),+ }) => {
        #[derive(Debug, PartialEq, Eq)]
        pub struct $name { $(pub $field: $ty),+ }
        impl $name {
            fn parse(v: &Value, path: &str) -> Checked<Self> {
                let obj = object(v, path)?;
                reject_unknown(obj, &[$($key),+], path)?;
                Ok(Self { $($field: $parse(require(obj, $key, path)?, &format!("{path}.{}", $key))?),+ })
            }
        }
    };
}
tagged!(Binding, "kind",
    "create-new" => CreateNew {},
    "bind-existing" => BindExisting { "threadRef" => thread_ref: String = text("PT") },
    "unresolved" => Unresolved { "candidateThreadRefs" => candidate_thread_refs: Vec<String> = refs("PT") });
tagged!(Description, "kind",
    "set-on-create" => SetOnCreate { "value" => value: String = read },
    "fill-if-empty" => FillIfEmpty { "value" => value: String = read },
    "leave" => Leave {});
tagged!(Core, "kind", "composite" => Composite {
    "components" => components: [(); 0] = read,
    "unifyingConcern" => unifying_concern: String = text("")
});
tagged!(Existing, "status",
    "absent" => Absent {},
    "same" => Same { "markerRef" => marker_ref: String = text("") },
    "same-scene-different-phase" => SameSceneDifferentPhase { "markerRefs" => marker_refs: Vec<String> = refs("") });
record!(PlotThread {
    "threadHypothesisId" => thread_hypothesis_id: String = text("plot-thread:"),
    "binding" => binding: Binding = Binding::parse,
    "name" => name: String = text(""),
    "description" => description: Description = Description::parse,
    "prominence" => prominence: Option<Prominence> = choice,
    "core" => core: Core = Core::parse
});
record!(Marker {
    "threadHypothesisId" => thread_hypothesis_id: String = text("plot-thread:"),
    "documentRef" => document_ref: String = text(""),
    "phaseType" => phase_type: PhaseType = choice,
    "note" => note: Option<String> = read,
    "developmentInferenceIds" => development_inference_ids: Vec<String> = refs(""),
    "evidenceAnchorIds" => evidence_anchor_ids: Vec<String> = evidence_ids,
    "existing" => existing: Existing = Existing::parse
});
#[derive(Debug, PartialEq, Eq)]
pub struct D4PlotReviewPayload {
    pub thread: PlotThread,
    pub markers: Vec<Marker>,
    pub blocked: bool,
    pub intent: Option<Intent>,
}

pub fn validate_d4_plot_review_payload(value: &Value) -> Checked<D4PlotReviewPayload> {
    let obj = object(value, "review")?;
    reject_unknown(obj, &["thread", "markers", "blocked", "intent"], "review")?;
    let field = |key| require(obj, key, "review");
    let thread = PlotThread::parse(field("thread")?, "thread")?;
    let blocked = read(field("blocked")?, "blocked")?;
    let intent = obj.get("intent").map(|v| choice(v, "intent")).transpose()?;
    let mut markers = Vec::new();
    let mut docs = HashSet::new();
    let mut claimed = HashSet::new();
    for (i, raw) in field("markers")?
        .as_array()
        .ok_or_else(|| invalid("markers"))?
        .iter()
        .enumerate()
    {
        let path = format!("markers[{i}]");
        let marker = Marker::parse(raw, &path)?;
        if marker.thread_hypothesis_id != thread.thread_hypothesis_id {
            return Err(validation_error("foreign-d4-root", path));
        }
        let existing: &[String] = match &marker.existing {
            Existing::Absent {} => &[],
            Existing::Same { marker_ref } => std::slice::from_ref(marker_ref),
            Existing::SameSceneDifferentPhase { marker_refs } => marker_refs,
        };
        if !docs.insert(marker.document_ref.clone())
            || existing.iter().any(|id| claimed.contains(id))
        {
            return Err(validation_error("duplicate-d4-item", path));
        }
        claimed.extend(existing.iter().cloned());
        markers.push(marker);
    }
    let fill = matches!(thread.description, Description::FillIfEmpty { .. });
    let consistent = match thread.binding {
        Binding::CreateNew {} => {
            !fill
                && !markers.is_empty()
                && markers
                    .iter()
                    .all(|m| matches!(m.existing, Existing::Absent {}))
        }
        Binding::BindExisting { .. } => {
            intent.is_none() && !matches!(thread.description, Description::SetOnCreate { .. })
        }
        Binding::Unresolved { .. } => intent.is_none() && blocked && !fill,
    };
    if !consistent {
        return Err(validation_error("inconsistent-d4-review", "review"));
    }
    Ok(D4PlotReviewPayload {
        thread,
        markers,
        blocked,
        intent,
    })
}

pub const D4_FORESHADOW_REVIEW_SCHEMA_ID: &str = "narrative.foreshadow.review";

choices!(LoadBearing {
    Critical,
    Supporting,
    Optional
});
choices!(ForeshadowStrength {
    Subtle,
    Moderate,
    Overt
});
choices!(Materiality {
    Major,
    Moderate,
    Minor
});
choices!(SetupSignalKind {
    CausalSeed,
    PropheticHint,
    ObjectPlant,
    CharacterTrait,
    AtmosphericMotif,
    DialogueEcho,
    Other
});
choices!(PayoffSignalKind {
    CausalUnlock,
    CharacterReveal,
    ObjectReturn,
    MotifResolution,
    ThematicPayoff,
    DialogueEcho,
    Other
});
choices!(BridgeKind {
    DirectEcho,
    CausalUnlock,
    CharacterReveal,
    ObjectReturn,
    MotifResolution,
    ThematicPayoff,
    Other
});

tagged!(ForeshadowBinding, "kind",
    "create-new" => CreateNew {},
    "bind-existing" => BindExisting { "foreshadowRef" => foreshadow_ref: String = text("FS") },
    "unresolved" => Unresolved { "candidateForeshadowRefs" => candidate_foreshadow_refs: Vec<String> = refs("FS") },
    "already-satisfied" => AlreadySatisfied { "foreshadowRef" => foreshadow_ref: String = text("FS") });
tagged!(SetupExisting, "status",
    "absent" => Absent {},
    "same" => Same { "setupRef" => setup_ref: String = text("") },
    "same-scene-different-anchor" => SameSceneDifferentAnchor { "setupRefs" => setup_refs: Vec<String> = refs("") });
tagged!(PayoffExisting, "status",
    "absent" => Absent {},
    "same" => Same { "payoffRef" => payoff_ref: String = text("") },
    "confirmed" => Confirmed {});

fn title(v: &Value, path: &str) -> Checked<String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid(path))
}
fn foreshadow_evidence(v: &Value, path: &str) -> Checked<Vec<String>> {
    let ids = evidence_ids(v, path)?;
    if ids.iter().any(|id| id == "ev:stub") {
        return Err(invalid(path));
    }
    Ok(ids)
}
record!(ForeshadowThread {
    "threadHypothesisId" => thread_hypothesis_id: String = text("foreshadow-thread:"),
    "binding" => binding: ForeshadowBinding = ForeshadowBinding::parse,
    "title" => title: String = title,
    "centralConcern" => central_concern: String = read,
    "intent" => intent: Description = Description::parse,
    "loadBearing" => load_bearing: Option<LoadBearing> = choice
});
record!(ForeshadowSetup {
    "threadHypothesisId" => thread_hypothesis_id: String = text("foreshadow-thread:"),
    "documentRef" => document_ref: String = text(""),
    "setupSignalId" => setup_signal_id: String = text(""),
    "signalKind" => signal_kind: Option<SetupSignalKind> = choice,
    "materiality" => materiality: Option<Materiality> = choice,
    "strength" => strength: Option<ForeshadowStrength> = choice,
    "note" => note: Option<String> = read,
    "evidenceAnchorIds" => evidence_anchor_ids: Vec<String> = foreshadow_evidence,
    "existing" => existing: SetupExisting = SetupExisting::parse
});
record!(ForeshadowPayoff {
    "threadHypothesisId" => thread_hypothesis_id: String = text("foreshadow-thread:"),
    "documentRef" => document_ref: String = text(""),
    "payoffSignalId" => payoff_signal_id: String = text(""),
    "signalKind" => signal_kind: Option<PayoffSignalKind> = choice,
    "materiality" => materiality: Option<Materiality> = choice,
    "note" => note: Option<String> = read,
    "evidenceAnchorIds" => evidence_anchor_ids: Vec<String> = foreshadow_evidence,
    "existing" => existing: PayoffExisting = PayoffExisting::parse
});
record!(ForeshadowLink {
    "threadHypothesisId" => thread_hypothesis_id: String = text("foreshadow-thread:"),
    "edgeInferenceId" => edge_inference_id: String = text(""),
    "setupSignalId" => setup_signal_id: String = text(""),
    "payoffSignalId" => payoff_signal_id: String = text(""),
    "bridgeKind" => bridge_kind: Option<BridgeKind> = choice,
    "evidenceAnchorIds" => evidence_anchor_ids: Vec<String> = foreshadow_evidence,
    "reversedSceneOrder" => reversed_scene_order: bool = read
});

#[derive(Debug, PartialEq, Eq)]
pub struct D4ForeshadowReviewPayload {
    pub thread: ForeshadowThread,
    pub setups: Vec<ForeshadowSetup>,
    pub payoffs: Vec<ForeshadowPayoff>,
    pub links: Vec<ForeshadowLink>,
    pub removed_same_scene_pair_count: u64,
    pub blocked: bool,
    pub needs_confirmation: bool,
    pub same_scene_order_conflict: bool,
    pub no_payoff_found: bool,
    pub omitted_kinds: [String; 1],
    pub intent: Option<Intent>,
}

fn children<T>(
    v: &Value,
    path: &str,
    root: &str,
    parse: fn(&Value, &str) -> Checked<T>,
) -> Checked<Vec<T>> {
    v.as_array()
        .ok_or_else(|| invalid(path))?
        .iter()
        .enumerate()
        .map(|(i, raw)| {
            let at = format!("{path}[{i}]");
            let child = parse(raw, &at)?;
            if raw["threadHypothesisId"] != root {
                return Err(validation_error("foreign-d4-root", at));
            }
            Ok(child)
        })
        .collect()
}

impl D4ForeshadowReviewPayload {
    fn check_links(&self) -> Checked<()> {
        let mut setups = HashMap::new();
        let mut payoffs = HashMap::new();
        for (i, s) in self.setups.iter().enumerate() {
            if setups.insert(&s.setup_signal_id, &s.document_ref).is_some() {
                return Err(validation_error(
                    "duplicate-d4-item",
                    format!("setups[{i}]"),
                ));
            }
        }
        for (i, p) in self.payoffs.iter().enumerate() {
            if payoffs
                .insert(&p.payoff_signal_id, &p.document_ref)
                .is_some()
            {
                return Err(validation_error(
                    "duplicate-d4-item",
                    format!("payoffs[{i}]"),
                ));
            }
        }
        let mut pairs = HashSet::new();
        for (i, link) in self.links.iter().enumerate() {
            let pair = (&link.setup_signal_id, &link.payoff_signal_id);
            let (Some(setup), Some(payoff)) = (setups.get(pair.0), payoffs.get(pair.1)) else {
                return Err(validation_error("unowned-d4-link", format!("links[{i}]")));
            };
            if setup == payoff {
                return Err(validation_error(
                    "same-scene-d4-link",
                    format!("links[{i}]"),
                ));
            }
            if !pairs.insert(pair) {
                return Err(validation_error("duplicate-d4-item", format!("links[{i}]")));
            }
        }
        Ok(())
    }

    fn check_review(&self) -> Checked<()> {
        let has_signals = !self.setups.is_empty() || !self.payoffs.is_empty();
        let complete = match self.thread.binding {
            ForeshadowBinding::AlreadySatisfied { .. } => {
                !has_signals
                    && self.links.is_empty()
                    && self.blocked
                    && matches!(self.thread.intent, Description::Leave {})
            }
            ForeshadowBinding::CreateNew {} => !self.setups.is_empty(),
            _ => has_signals,
        };
        if !complete {
            return Err(validation_error("incomplete-d4-aggregate", "review"));
        }
        self.check_links()?;
        let fill = matches!(self.thread.intent, Description::FillIfEmpty { .. });
        let consistent = match self.thread.binding {
            ForeshadowBinding::CreateNew {} => {
                !fill
                    && self
                        .setups
                        .iter()
                        .all(|s| matches!(s.existing, SetupExisting::Absent {}))
                    && self
                        .payoffs
                        .iter()
                        .all(|p| matches!(p.existing, PayoffExisting::Absent {}))
            }
            ForeshadowBinding::BindExisting { .. } => {
                !matches!(self.thread.intent, Description::SetOnCreate { .. })
            }
            ForeshadowBinding::Unresolved { .. } => {
                self.blocked && self.needs_confirmation && !fill
            }
            ForeshadowBinding::AlreadySatisfied { .. } => true,
        };
        if !consistent
            || (self.intent.is_some()
                && !matches!(self.thread.binding, ForeshadowBinding::CreateNew {}))
            || (!self.blocked && (self.links.len() >= 2 || self.same_scene_order_conflict))
            || (!self.needs_confirmation
                && self
                    .setups
                    .iter()
                    .any(|s| matches!(s.existing, SetupExisting::SameSceneDifferentAnchor { .. })))
            || (self.no_payoff_found && (!self.payoffs.is_empty() || !self.links.is_empty()))
        {
            return Err(validation_error("inconsistent-d4-review", "review"));
        }
        Ok(())
    }
}

pub fn validate_d4_foreshadow_review_payload(value: &Value) -> Checked<D4ForeshadowReviewPayload> {
    let obj = object(value, "review")?;
    reject_unknown(
        obj,
        &[
            "thread",
            "setups",
            "payoffs",
            "links",
            "removedSameScenePairCount",
            "blocked",
            "needsConfirmation",
            "sameSceneOrderConflict",
            "noPayoffFound",
            "omittedKinds",
            "intent",
        ],
        "review",
    )?;
    let field = |key| require(obj, key, "review");
    let thread = ForeshadowThread::parse(field("thread")?, "thread")?;
    let root = &thread.thread_hypothesis_id;
    let omitted_kinds: [String; 1] = read(field("omittedKinds")?, "omittedKinds")?;
    if omitted_kinds != ["core"] {
        return Err(invalid("omittedKinds"));
    }
    let payload = D4ForeshadowReviewPayload {
        setups: children(field("setups")?, "setups", root, ForeshadowSetup::parse)?,
        payoffs: children(field("payoffs")?, "payoffs", root, ForeshadowPayoff::parse)?,
        links: children(field("links")?, "links", root, ForeshadowLink::parse)?,
        thread,
        removed_same_scene_pair_count: integer_json_u64(field("removedSameScenePairCount")?)
            .ok_or_else(|| invalid("removedSameScenePairCount"))?,
        blocked: read(field("blocked")?, "blocked")?,
        needs_confirmation: read(field("needsConfirmation")?, "needsConfirmation")?,
        same_scene_order_conflict: read(
            field("sameSceneOrderConflict")?,
            "sameSceneOrderConflict",
        )?,
        no_payoff_found: read(field("noPayoffFound")?, "noPayoffFound")?,
        omitted_kinds,
        intent: obj.get("intent").map(|v| choice(v, "intent")).transpose()?,
    };
    payload.check_review()?;
    Ok(payload)
}
