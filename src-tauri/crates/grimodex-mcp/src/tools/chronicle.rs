//! Chronicle (作中年表) tools — parity with the in-app agent chronicle tools.
//!
//! Reads (`list_events`, `get_event_detail`, `get_character_timeline`,
//! `get_chronicle_state`) return the same JSON shapes as
//! `chronicleReadTools.ts`. `get_chronicle_state` runs the Rust port of the TS
//! snapshot derive (`crate::chronicle_snapshot`), gated against drift by a
//! shared fixture.
//!
//! Writes (8 tools) are tracked the same way the in-app `agent_event_*`
//! commands are: one BEGIN IMMEDIATE tx writes the entity rows + undo_journal +
//! change_events(domain "event"), surface "mcp". Each write is gated
//! readonly → license → knowledgeWrite policy, like the foreshadow writes.

use grimodex_core::chronicle_time::CHRONICLE_EVENT_DATE_REQUIRED;
use std::collections::HashMap;

use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::ErrorData;
use schemars;
use serde::{Deserialize, Serialize};

use crate::chronicle_snapshot as snap;
use grimodex_db::chronicle_read::live_scenes;
use crate::db;
use crate::server::{internal_err, GrimodexServer};

fn ok_json<T: Serialize>(value: &T) -> Result<CallToolResult, ErrorData> {
    let json = serde_json::to_string_pretty(value).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![ContentBlock::text(json)]))
}

fn ok_null() -> Result<CallToolResult, ErrorData> {
    Ok(CallToolResult::success(vec![ContentBlock::text(
        "null".to_string(),
    )]))
}

/// Shared write gate: readonly (call-time) → license → knowledgeWrite policy.
fn ensure_write_allowed(server: &GrimodexServer) -> Result<(), ErrorData> {
    if server.readonly {
        return Err(ErrorData::invalid_params(
            "Server is running in readonly mode; write tools are disabled",
            None,
        ));
    }
    server.ensure_license_allows_write()?;
    let policy = server.reload_policy()?;
    if !policy.knowledge_write {
        return Err(ErrorData::invalid_params(
            "knowledgeWrite policy is off for this project",
            None,
        ));
    }
    Ok(())
}

/// Require an event id in the active project for write-by-id tools.
fn ensure_event_visible_for_write(
    server: &GrimodexServer,
    event_id: &str,
) -> Result<(), ErrorData> {
    if !event_visible_for_write(server, event_id)? {
        return Err(ErrorData::invalid_params("event not found", None));
    }
    Ok(())
}

fn event_visible_for_write(server: &GrimodexServer, event_id: &str) -> Result<bool, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let visible: bool = conn
        .query_row(
            "SELECT EXISTS(
                SELECT 1 FROM events
                 WHERE id = ?1 AND project_id = ?2
             )",
            rusqlite::params![event_id, server.project_id()],
            |row| row.get(0),
        )
        .map_err(internal_err)?;
    Ok(visible)
}

fn valid_kind(kind: &str) -> bool {
    matches!(kind, "generic" | "birth" | "death")
}

fn valid_precision(precision: &str) -> bool {
    matches!(precision, "exact" | "approx" | "unknown")
}

// schema の定義にだけ使う（値は文字列で受けて、実行側で検査する）。
#[allow(dead_code)]
#[derive(schemars::JsonSchema)]
#[schemars(rename_all = "lowercase")]
enum PrecisionSchema {
    Exact,
    Approx,
    Unknown,
}

// schema の定義にだけ使う。
#[allow(dead_code)]
#[derive(schemars::JsonSchema)]
#[schemars(rename_all = "lowercase")]
enum StartGranularitySchema {
    Season,
    Year,
    Month,
    Day,
    Time,
}

// 作成だけは日付なしを許す。更新で開始日を消す指定は公開しない。
#[allow(dead_code)]
#[derive(schemars::JsonSchema)]
#[schemars(rename_all = "lowercase")]
enum CreateGranularitySchema {
    None,
    Season,
    Year,
    Month,
    Day,
    Time,
}

const REVEAL_SCENE_NOTE: &str =
    "scene_id is not in the reading order, so revealedToReader was not judged.";

type RevealScene = snap::RevealSceneMark;

struct RevealSceneContext {
    by_event_id: HashMap<String, RevealScene>,
    scene_id_outside_reading_order: bool,
}

fn reveal_scene_context(
    conn: &rusqlite::Connection,
    project_id: &str,
    scene_id: Option<&str>,
) -> Result<RevealSceneContext, ErrorData> {
    let event_scenes =
        db::chronicle_event_reveal_scene_ids(conn, project_id).map_err(internal_err)?;
    if event_scenes.is_empty() {
        return Ok(RevealSceneContext {
            by_event_id: HashMap::new(),
            scene_id_outside_reading_order: false,
        });
    }

    let scene_id = scene_id.map(str::trim).filter(|id| !id.is_empty());
    let nodes = live_scenes(conn, project_id).map_err(internal_err)?;
    let reading_order = grimodex_core::chronicle_order::reading_order_from_list(&nodes);
    let current_order = scene_id.and_then(|id| reading_order.get(id)).copied();
    let scene_id_outside_reading_order = scene_id.is_some() && current_order.is_none();
    let title_by_id: HashMap<&str, &str> = nodes
        .iter()
        .filter_map(|node| node.title.as_deref().map(|title| (node.id.as_str(), title)))
        .collect();
    let by_event_id = event_scenes
        .into_iter()
        .filter_map(|(event_id, reveal_scene_id)| {
            let title = title_by_id.get(reveal_scene_id.as_str())?;
            let mark = snap::make_reveal_scene_mark(
                &reveal_scene_id,
                scene_id,
                &reading_order,
                title,
            )?;
            Some((event_id, mark))
        })
        .collect();

    Ok(RevealSceneContext {
        by_event_id,
        scene_id_outside_reading_order,
    })
}

// ───────── read: list_events ─────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListEventsParams {
    /// Optional kind filter: "birth" | "death" | "generic". Omit for all.
    pub kind: Option<String>,
    /// 省略可。執筆中の場面 id。開示済みかの判定に使う。
    pub scene_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventListItem {
    id: String,
    title: String,
    kind: String,
    ordinal: String,
    /// Aggregate OCC token used as `baseVersion` by Event write tools.
    version: i64,
    start_time: Option<i64>,
    /// 暦整形済みの絶対日付（暦なし/粒度 none は None）。TS list_events と同 shape。
    start_date: Option<String>,
    primary_character: Option<String>,
    precision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal_scene: Option<RevealScene>,
}

#[derive(Serialize)]
struct EventListResult {
    events: Vec<EventListItem>,
    #[serde(rename = "revealSceneNote", skip_serializing_if = "Option::is_none")]
    reveal_scene_note: Option<&'static str>,
}

pub async fn list_events(
    server: &GrimodexServer,
    params: ListEventsParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let project_id = server.project_id();
    let events = db::chronicle_list_events(&conn, &project_id).map_err(internal_err)?;
    let reveal_context = reveal_scene_context(&conn, &project_id, params.scene_id.as_deref())?;
    let hidden_codex_ids =
        db::chronicle_hidden_codex_ids(&conn, &project_id).map_err(internal_err)?;
    let names =
        db::chronicle_codex_names(&conn, &project_id, &hidden_codex_ids).map_err(internal_err)?;
    let calendar = db::chronicle_get_calendar(&conn, &project_id).map_err(internal_err)?;
    let cal_input = parse_calendar(calendar);
    let kind = params.kind.as_deref().map(str::trim).unwrap_or("");
    let filtered: Vec<EventListItem> = events
        .into_iter()
        .filter(|e| !valid_kind(kind) || e.kind == kind)
        .map(|e| {
            let reveal_scene = reveal_context.by_event_id.get(&e.id).cloned();
            let precision = e.effective_precision().to_owned();
            EventListItem {
                id: e.id,
                title: e.title,
                kind: e.kind,
                ordinal: e.ordinal,
                version: e.version,
                start_time: e.start_time,
                start_date: fmt_event_date(
                    cal_input.as_ref(),
                    e.start_time,
                    e.start_minute,
                    &e.start_granularity,
                ),
                // `e.primaryCodexId ? (names.get(id) ?? null) : null`: a present id
                // whose codex is missing resolves to JSON null, not "".
                primary_character: e
                    .primary_codex_id
                    .as_ref()
                    .and_then(|id| names.get(id).cloned()),
                precision,
                reveal_scene,
            }
        })
        .collect();
    let reveal_scene_note = (reveal_context.scene_id_outside_reading_order
        && filtered.iter().any(|event| event.reveal_scene.is_some()))
    .then_some(REVEAL_SCENE_NOTE);
    ok_json(&EventListResult {
        events: filtered,
        reveal_scene_note,
    })
}

// ───────── read: get_event_detail ─────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetEventDetailParams {
    /// The event id.
    pub event_id: String,
    /// 省略可。執筆中の場面 id。開示済みかの判定に使う。
    pub scene_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DetailParticipant {
    codex_id: String,
    name: Option<String>,
    role: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DetailScene {
    scene_id: String,
    title: Option<String>,
}

#[derive(Serialize)]
struct DetailRelation {
    cause: Option<String>,
    effect: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EventDetail {
    id: String,
    title: String,
    note: Option<String>,
    kind: String,
    ordinal: String,
    /// Aggregate OCC token used as `baseVersion` by Event write tools.
    version: i64,
    start_time: Option<i64>,
    end_time: Option<i64>,
    start_minute: Option<i64>,
    end_minute: Option<i64>,
    start_granularity: String,
    end_granularity: String,
    /// 暦整形済みの絶対日付（両端。暦なし/粒度 none は None）。TS get_event_detail と同 shape。
    start_date: Option<String>,
    end_date: Option<String>,
    precision: String,
    primary_character: Option<String>,
    location: Option<String>,
    participants: Vec<DetailParticipant>,
    scenes: Vec<DetailScene>,
    relations: Vec<DetailRelation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal_scene: Option<RevealScene>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal_scene_note: Option<&'static str>,
}

/// `codexId ? (names.get(id) ?? null) : null` — both an absent id and a
/// present-but-unknown codex resolve to JSON null.
fn name_or_null(names: &HashMap<String, String>, id: &Option<String>) -> Option<String> {
    id.as_ref().and_then(|id| names.get(id).cloned())
}

pub async fn get_event_detail(
    server: &GrimodexServer,
    params: GetEventDetailParams,
) -> Result<CallToolResult, ErrorData> {
    let event_id = params.event_id.trim().to_string();
    if event_id.is_empty() {
        return ok_null();
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let project_id = server.project_id();

    let events = db::chronicle_list_events(&conn, &project_id).map_err(internal_err)?;
    let Some(ev) = events.iter().find(|e| e.id == event_id).cloned() else {
        return ok_null();
    };
    let reveal_context = reveal_scene_context(&conn, &project_id, params.scene_id.as_deref())?;
    let reveal_scene = reveal_context.by_event_id.get(&ev.id).cloned();
    let reveal_scene_note = (reveal_context.scene_id_outside_reading_order
        && reveal_scene.is_some())
    .then_some(REVEAL_SCENE_NOTE);
    let hidden_codex_ids =
        db::chronicle_hidden_codex_ids(&conn, &project_id).map_err(internal_err)?;
    let names =
        db::chronicle_codex_names(&conn, &project_id, &hidden_codex_ids).map_err(internal_err)?;
    let participants = db::chronicle_list_participants(&conn, &project_id, &hidden_codex_ids)
        .map_err(internal_err)?;
    let scene_events = db::chronicle_list_scene_events(&conn, &project_id).map_err(internal_err)?;
    let relations = db::chronicle_list_relations(&conn, &project_id).map_err(internal_err)?;
    let scene_titles = db::chronicle_scene_titles(&conn, &project_id).map_err(internal_err)?;
    let calendar = db::chronicle_get_calendar(&conn, &project_id).map_err(internal_err)?;
    let cal_input = parse_calendar(calendar);
    let title_by_event: HashMap<&str, &str> = events
        .iter()
        .map(|e| (e.id.as_str(), e.title.as_str()))
        .collect();

    let detail = EventDetail {
        id: ev.id.clone(),
        title: ev.title.clone(),
        note: ev.note.clone(),
        kind: ev.kind.clone(),
        ordinal: ev.ordinal.clone(),
        version: ev.version,
        start_time: ev.start_time,
        end_time: ev.end_time,
        start_minute: ev.start_minute,
        end_minute: ev.end_minute,
        start_granularity: ev.start_granularity.clone(),
        end_granularity: ev.end_granularity.clone(),
        start_date: fmt_event_date(
            cal_input.as_ref(),
            ev.start_time,
            ev.start_minute,
            &ev.start_granularity,
        ),
        end_date: fmt_event_date(
            cal_input.as_ref(),
            ev.end_time,
            ev.end_minute,
            &ev.end_granularity,
        ),
        precision: ev.effective_precision().to_owned(),
        primary_character: name_or_null(&names, &ev.primary_codex_id),
        location: name_or_null(&names, &ev.location_codex_id),
        participants: participants
            .iter()
            .filter(|p| p.event_id == event_id)
            .map(|p| DetailParticipant {
                codex_id: p.codex_entry_id.clone(),
                name: names.get(&p.codex_entry_id).cloned(),
                role: p.role.clone(),
            })
            .collect(),
        scenes: scene_events
            .iter()
            .filter(|s| s.event_id == event_id)
            .map(|s| DetailScene {
                scene_id: s.scene_id.clone(),
                title: scene_titles.get(&s.scene_id).cloned(),
            })
            .collect(),
        relations: relations
            .iter()
            .filter(|r| r.cause_id == event_id || r.effect_id == event_id)
            .map(|r| DetailRelation {
                cause: title_by_event
                    .get(r.cause_id.as_str())
                    .map(|s| s.to_string()),
                effect: title_by_event
                    .get(r.effect_id.as_str())
                    .map(|s| s.to_string()),
            })
            .collect(),
        reveal_scene,
        reveal_scene_note,
    };
    ok_json(&detail)
}

// ───────── read: get_character_timeline ─────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetCharacterTimelineParams {
    /// The character's codex entry id.
    pub codex_id: String,
    /// 省略可。執筆中の場面 id。開示済みかの判定に使う。
    pub scene_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TimelineEvent {
    id: String,
    title: String,
    kind: String,
    ordinal: String,
    start_time: Option<i64>,
    age_at_event: Option<i64>,
    precision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reveal_scene: Option<RevealScene>,
}

#[derive(Serialize)]
struct CharacterTimeline {
    character: String,
    events: Vec<TimelineEvent>,
    #[serde(rename = "revealSceneNote", skip_serializing_if = "Option::is_none")]
    reveal_scene_note: Option<&'static str>,
}

pub async fn get_character_timeline(
    server: &GrimodexServer,
    params: GetCharacterTimelineParams,
) -> Result<CallToolResult, ErrorData> {
    let codex_id = params.codex_id.trim().to_string();
    if codex_id.is_empty() {
        return ok_null();
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let project_id = server.project_id();

    let hidden_codex_ids =
        db::chronicle_hidden_codex_ids(&conn, &project_id).map_err(internal_err)?;
    let names =
        db::chronicle_codex_names(&conn, &project_id, &hidden_codex_ids).map_err(internal_err)?;
    let Some(character) = names.get(&codex_id).cloned() else {
        return ok_null();
    };
    let events = db::chronicle_list_events(&conn, &project_id).map_err(internal_err)?;
    let reveal_context = reveal_scene_context(&conn, &project_id, params.scene_id.as_deref())?;
    let participants = db::chronicle_list_participants(&conn, &project_id, &hidden_codex_ids)
        .map_err(internal_err)?;
    let calendar = db::chronicle_get_calendar(&conn, &project_id).map_err(internal_err)?;

    let participant_event_ids: std::collections::HashSet<&str> = participants
        .iter()
        .filter(|p| p.codex_entry_id == codex_id)
        .map(|p| p.event_id.as_str())
        .collect();

    // birthTime = min start_time over the character's birth events.
    let mut birth_time: Option<i64> = None;
    for e in &events {
        if e.primary_codex_id.as_deref() == Some(codex_id.as_str())
            && e.kind == "birth"
            && e.effective_precision() != "unknown"
        {
            let st = e.start_time.unwrap_or_default();
            birth_time = Some(birth_time.map_or(st, |b| b.min(st)));
        }
    }
    let days_per_year = calendar.as_ref().map_or(0, |c| c.days_per_year);
    let cal_input = parse_calendar(calendar);

    // events come ordered (ordinal asc, id asc) == the stable cmpKeys(ordinal) order.
    let involved: Vec<TimelineEvent> = events
        .iter()
        .filter(|e| {
            e.primary_codex_id.as_deref() == Some(codex_id.as_str())
                || participant_event_ids.contains(e.id.as_str())
        })
        .map(|e| TimelineEvent {
            id: e.id.clone(),
            title: e.title.clone(),
            kind: e.kind.clone(),
            ordinal: e.ordinal.clone(),
            start_time: e.start_time,
            age_at_event: match (birth_time, e.start_time, cal_input.as_ref()) {
                (Some(b), Some(st), Some(c)) if days_per_year > 0 => {
                    Some(snap::compute_age(b, st, c))
                }
                _ => None,
            },
            precision: e.effective_precision().to_owned(),
            reveal_scene: reveal_context.by_event_id.get(&e.id).cloned(),
        })
        .collect();

    let reveal_scene_note = (reveal_context.scene_id_outside_reading_order
        && involved.iter().any(|event| event.reveal_scene.is_some()))
    .then_some(REVEAL_SCENE_NOTE);
    ok_json(&CharacterTimeline {
        character,
        events: involved,
        reveal_scene_note,
    })
}

// ───────── read: get_chronicle_state ─────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetChronicleStateParams {
    /// The scene to anchor the world-state snapshot to. Required (MCP has no
    /// notion of an "active scene").
    pub scene_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CalendarSummary<'a> {
    days_per_year: i64,
    start_year: i64,
    months: &'a str,
    leap_rule: &'a str,
    reform: &'a str,
}

/// 出来事の day 番号を暦整形した絶対日付文字列（TS の fmtEventDate と同 shape）。
/// 暦なし/粒度 none/日付欠落は None。lang は get_chronicle_state と同じ ja 固定。
fn fmt_event_date(
    cal: Option<&snap::CalendarInput>,
    day: Option<i64>,
    minute: Option<i64>,
    granularity: &str,
) -> Option<String> {
    let cal = cal?;
    let s = snap::format_chronicle_date(day, minute, granularity, cal, "ja");
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn parse_calendar(raw: Option<db::ChronicleCalendarRaw>) -> Option<snap::CalendarInput> {
    let raw = raw?;
    let season_boundaries =
        serde_json::from_str::<Vec<snap::SeasonBoundary>>(&raw.season_boundaries)
            .unwrap_or_default();
    let months = serde_json::from_str::<Vec<snap::MonthDef>>(&raw.months).unwrap_or_default();
    let weekday_names = serde_json::from_str::<Vec<String>>(&raw.weekday_names).unwrap_or_default();
    let leap = serde_json::from_str::<snap::LeapRule>(&raw.leap_rule).unwrap_or_default();
    Some(snap::CalendarInput {
        days_per_year: raw.days_per_year,
        season_boundaries,
        start_year: raw.start_year,
        months,
        weekday_names,
        weekday_start_index: raw.weekday_start_index,
        leap,
        age_reckoning: raw.age_reckoning,
    })
}

pub async fn get_chronicle_state(
    server: &GrimodexServer,
    params: GetChronicleStateParams,
) -> Result<CallToolResult, ErrorData> {
    let scene_id = params
        .scene_id
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if scene_id.is_empty() {
        return ok_null();
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let project_id = server.project_id();

    let events = db::chronicle_list_events(&conn, &project_id).map_err(internal_err)?;
    if events.is_empty() {
        return ok_null();
    }
    let hidden_codex_ids =
        db::chronicle_hidden_codex_ids(&conn, &project_id).map_err(internal_err)?;
    let participants = db::chronicle_list_participants(&conn, &project_id, &hidden_codex_ids)
        .map_err(internal_err)?;
    let scene_events = db::chronicle_list_scene_events(&conn, &project_id).map_err(internal_err)?;
    let relations = db::chronicle_list_relations(&conn, &project_id).map_err(internal_err)?;
    let calendar = db::chronicle_get_calendar(&conn, &project_id).map_err(internal_err)?;
    let calendar_summary = calendar.as_ref().map(|calendar| CalendarSummary {
        days_per_year: calendar.days_per_year,
        start_year: calendar.start_year,
        months: &calendar.months,
        leap_rule: &calendar.leap_rule,
        reform: &calendar.reform,
    });
    let codex_names =
        db::chronicle_codex_names(&conn, &project_id, &hidden_codex_ids).map_err(internal_err)?;
    let scenes = live_scenes(&conn, &project_id).map_err(internal_err)?;
    let order_calendar = calendar.as_ref().map(|raw| raw.order_calendar());
    let input = snap::AssembleInput {
        scene_id,
        events: events
            .into_iter()
            .map(|e| snap::EventInput {
                id: e.id,
                reveal_scene_id: e.reveal_scene_id,
                title: e.title,
                note: e.note,
                ordinal: e.ordinal,
                primary_codex_id: e
                    .primary_codex_id
                    .filter(|id| !hidden_codex_ids.contains(id)),
                location_codex_id: e.location_codex_id,
                start_time: e.start_time,
                end_time: e.end_time,
                end_minute: e.end_minute,
                end_granularity: e.end_granularity,
                start_minute: e.start_minute,
                start_granularity: e.start_granularity,
                kind: e.kind,
                precision: e.precision,
            })
            .collect(),
        participants: participants
            .into_iter()
            .map(|p| snap::ParticipantInput {
                event_id: p.event_id,
                codex_entry_id: p.codex_entry_id,
            })
            .collect(),
        relations: relations
            .into_iter()
            .map(|r| snap::RelationInput {
                cause_id: r.cause_id,
                effect_id: r.effect_id,
            })
            .collect(),
        scene_events: scene_events
            .into_iter()
            .map(|s| grimodex_core::chronicle_order::SceneEventLink {
                scene_id: s.scene_id,
                event_id: s.event_id,
            })
            .collect(),
        calendar: parse_calendar(calendar.clone()),
        codex_names,
        // MCP has no app i18n; default to ja (matches AssembleInput default).
        lang: None,
    };
    let mut snapshot = serde_json::to_value(snap::assemble_snapshot(
        &input, &scenes, &scenes, order_calendar.as_ref(),
    )).map_err(internal_err)?;
    if let (Some(calendar), Some(object)) = (calendar_summary, snapshot.as_object_mut()) {
        object.insert(
            "calendar".to_string(),
            serde_json::to_value(calendar).map_err(internal_err)?,
        );
    }
    ok_json(&snapshot)
}

// ───────── writes ─────────

#[allow(dead_code)]
fn map_write(
    outcome: anyhow::Result<Option<db::EventWriteResult>>,
    not_found_msg: &str,
) -> Result<CallToolResult, ErrorData> {
    match outcome.map_err(internal_err)? {
        Some(res) => ok_json(&res),
        None => Err(ErrorData::invalid_params(not_found_msg.to_string(), None)),
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct CreateEventParams {
    /// Stable logical request id. Reuse it only when retrying this create.
    pub request_id: String,
    /// Event title (required).
    pub title: String,
    /// Freeform note (optional).
    pub note: Option<String>,
    /// "generic" | "birth" | "death" (default "generic").
    pub kind: Option<String>,
    /// Home-lane character codex id (optional).
    pub primary_codex_id: Option<String>,
    /// Location codex id (optional).
    pub location_codex_id: Option<String>,
    /// Optional days from epoch. Omit dates and minutes for the undated holding area.
    pub start_time: Option<i64>,
    /// Required for dated events. Undated events are treated as unknown.
    #[schemars(with = "Option<PrecisionSchema>")]
    pub precision: Option<String>,
    /// Interval end time (optional).
    pub end_time: Option<i64>,
    /// Time of day for the start, in minutes (0-1439, 24h clock; optional).
    pub start_minute: Option<i64>,
    /// Time of day for the end, in minutes (0-1439, 24h clock; optional).
    pub end_minute: Option<i64>,
    /// Inferred when omitted. Use 'none' only without dates or minutes.
    #[schemars(with = "Option<CreateGranularitySchema>")]
    pub start_granularity: Option<String>,
    /// How precise the end date is: 'none'|'season'|'year'|'month'|'day'|'time' (default 'none').
    pub end_granularity: Option<String>,
    /// Deprecated: `true` is rejected; `false` is ignored.
    #[serde(default)]
    #[schemars(skip)]
    pub secret: Option<bool>,
    /// Optional scene ID to save as the event's disclosure scene. Omit or pass an empty string to leave it unset.
    pub reveal_scene_id: Option<String>,
    /// Participant codex ids to attach (optional).
    pub participant_codex_ids: Option<Vec<String>>,
    /// Scene ids to stamp this event onto (optional).
    pub scene_ids: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateEventResult {
    id: String,
    title: String,
    /// Initial aggregate OCC token. Pass this as `base_version` to the next write.
    version: i64,
}

fn event_write_error(error: anyhow::Error) -> ErrorData {
    use grimodex_core::chronicle_time::ChronicleDateRangeError;
    if matches!(
        error.downcast_ref(),
        Some(ChronicleDateRangeError::EventDateRequired)
    ) {
        ErrorData::invalid_params(CHRONICLE_EVENT_DATE_REQUIRED, None)
    } else {
        internal_err(error)
    }
}

pub async fn create_event(
    server: &GrimodexServer,
    params: CreateEventParams,
) -> Result<CallToolResult, ErrorData> {
    if params.secret == Some(true) {
        return Err(ErrorData::invalid_params(
            "secret is no longer supported: events cannot be hidden from the AI",
            None,
        ));
    }
    if params.precision.as_deref().is_some_and(|p| !valid_precision(p))
        || (params.start_time.is_some() && params.precision.is_none())
    {
        return Err(ErrorData::invalid_params(
            "precision is required for dated events and must be one of: exact, approx, unknown",
            None,
        ));
    }
    ensure_write_allowed(server)?;
    let title = crate::sanitize::sanitize_name(&params.title)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let note = params
        .note
        .as_deref()
        .map(crate::sanitize::sanitize_freetext)
        .transpose()
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let kind = params.kind.as_deref().filter(|k| valid_kind(k));
    let participants = params.participant_codex_ids.unwrap_or_default();
    let scene_ids = params.scene_ids.unwrap_or_default();

    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let res = grimodex_db::agent_writes::agent_event_create_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentEventCreatePayload {
            request_id: request_id.to_string(),
            event_id: None,
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            title: Some(title.clone()),
            note,
            detail: None,
            ordinal: None,
            primary_codex_id: params.primary_codex_id,
            lane_group: None,
            location_codex_id: params.location_codex_id,
            start_time: params.start_time,
            end_time: params.end_time,
            start_minute: params.start_minute,
            end_minute: params.end_minute,
            start_granularity: params.start_granularity,
            end_granularity: params.end_granularity,
            precision: params.precision,
            kind: kind.map(str::to_string),
            secret: None,
            reveal_scene_id: params.reveal_scene_id,
            participant_codex_ids: Some(participants),
            scene_ids: Some(scene_ids),
        },
    )
    .map_err(event_write_error)?;
    ok_json(&CreateEventResult {
        id: res["entityId"]
            .as_str()
            .ok_or_else(|| internal_err("Event writer returned no entityId"))?
            .to_string(),
        title,
        version: res["version"]
            .as_i64()
            .ok_or_else(|| internal_err("Event writer returned no version"))?,
    })
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct UpdateEventParams {
    /// Stable logical request id. Reuse it only when retrying this update.
    pub request_id: String,
    /// The event id (required).
    pub event_id: String,
    /// Required aggregate OCC token returned by create/list/detail/the previous write.
    pub base_version: i64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub title: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub note: Option<Option<String>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub kind: Option<Option<String>>,
    /// Omit to leave unchanged or pass an empty string to clear. Author-entered values are kept on all-projects connections and can be cleared on write-enabled connections pinned to one project; explicit locks always hold.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub primary_codex_id: Option<Option<String>>,
    /// Omit to leave unchanged or pass an empty string to clear. Author-entered values are kept on all-projects connections and can be cleared on write-enabled connections pinned to one project; explicit locks always hold.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub location_codex_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_i64")]
    #[schemars(with = "Option<i64>")]
    pub start_time: Option<Option<i64>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_i64"
    )]
    #[schemars(with = "Option<i64>")]
    pub end_time: Option<Option<i64>>,
    /// Start time of day in minutes (0-1439, 24h clock).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_i64"
    )]
    #[schemars(with = "Option<i64>")]
    pub start_minute: Option<Option<i64>>,
    /// End time of day in minutes (0-1439, 24h clock).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_i64"
    )]
    #[schemars(with = "Option<i64>")]
    pub end_minute: Option<Option<i64>>,
    /// Start date precision: 'season'|'year'|'month'|'day'|'time'; 'none' is not allowed.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<StartGranularitySchema>")]
    pub start_granularity: Option<Option<String>>,
    /// End date precision: 'none'|'season'|'year'|'month'|'day'|'time'.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub end_granularity: Option<Option<String>>,
    /// Optional date confidence: exact, approx, or unknown.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<PrecisionSchema>")]
    pub precision: Option<Option<String>>,
    /// Deprecated: `true` is rejected; `false` is ignored.
    #[serde(default)]
    #[schemars(skip)]
    pub secret: Option<bool>,
    /// Optional scene ID to save as the event's disclosure scene. Omit to leave unchanged or pass an empty string to clear.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_string"
    )]
    #[schemars(with = "Option<String>")]
    pub reveal_scene_id: Option<Option<String>>,
}

fn deserialize_nullable_string<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

fn deserialize_nullable_i64<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<i64>::deserialize(deserializer).map(Some)
}

fn event_update_field<T>(
    field: &str,
    value: Option<Option<T>>,
    expected: &str,
) -> Result<Option<T>, ErrorData> {
    match value {
        Some(None) => Err(ErrorData::invalid_params(
            format!(
                "invalid args `{field}` for command `agent_event_update`: expected a {expected}"
            ),
            None,
        )),
        _ => Ok(value.flatten()),
    }
}

pub async fn update_event(
    server: &GrimodexServer,
    params: UpdateEventParams,
) -> Result<CallToolResult, ErrorData> {
    if params.secret == Some(true) {
        return Err(ErrorData::invalid_params(
            "secret is no longer supported: events cannot be hidden from the AI",
            None,
        ));
    }
    if params.start_time == Some(None) {
        return Err(ErrorData::invalid_params(
            CHRONICLE_EVENT_DATE_REQUIRED,
            None,
        ));
    }
    let title = event_update_field("title", params.title, "string")?;
    let note = event_update_field("note", params.note, "string")?;
    let kind = event_update_field("kind", params.kind, "string")?;
    let primary_codex_id =
        event_update_field("primary_codex_id", params.primary_codex_id, "string")?;
    let location_codex_id =
        event_update_field("location_codex_id", params.location_codex_id, "string")?;
    let end_time = event_update_field("end_time", params.end_time, "number")?;
    let start_minute = event_update_field("start_minute", params.start_minute, "number")?;
    let end_minute = event_update_field("end_minute", params.end_minute, "number")?;
    let start_granularity =
        event_update_field("start_granularity", params.start_granularity, "string")?;
    let end_granularity = event_update_field("end_granularity", params.end_granularity, "string")?;
    let precision = event_update_field("precision", params.precision, "string")?;
    let reveal_scene_id = event_update_field("reveal_scene_id", params.reveal_scene_id, "string")?;
    if start_granularity.as_deref() == Some("none") {
        return Err(ErrorData::invalid_params(
            CHRONICLE_EVENT_DATE_REQUIRED,
            None,
        ));
    }
    if precision
        .as_deref()
        .is_some_and(|value| !valid_precision(value))
    {
        return Err(ErrorData::invalid_params(
            "precision must be one of: exact, approx, unknown",
            None,
        ));
    }
    ensure_write_allowed(server)?;
    let event_id = params.event_id.trim().to_string();
    if event_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "event_id must not be empty",
            None,
        ));
    }
    if let Some(k) = kind.as_deref() {
        if !valid_kind(k) {
            return Err(ErrorData::invalid_params(
                "invalid kind (expected generic|birth|death)",
                None,
            ));
        }
    }
    let title = title
        .as_deref()
        .map(crate::sanitize::sanitize_name)
        .transpose()
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let note = note
        .as_deref()
        .map(crate::sanitize::sanitize_freetext)
        .transpose()
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;

    ensure_event_visible_for_write(server, &event_id)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_event_update_with_request_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentEventUpdatePayload {
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            event_id,
            base_version: params.base_version,
            title,
            note,
            detail: None,
            ordinal: None,
            primary_codex_id,
            lane_group: None,
            location_codex_id,
            start_time: params.start_time.flatten(),
            end_time,
            start_minute,
            end_minute,
            start_granularity,
            end_granularity,
            precision,
            kind,
            secret: None,
            reveal_scene_id,
            author_reveal_scene_id: None,
            human_approval: None,
        },
        Some(request_id),
        server.event_write_exemption(),
    )
    .map_err(event_write_error)?;
    ok_json(&outcome)
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct EventIdParams {
    /// Stable logical request id. Reuse it only when retrying this delete.
    pub request_id: String,
    /// The event id (required).
    pub event_id: String,
    /// Required aggregate OCC token returned by create/list/detail/the previous write.
    pub base_version: i64,
}

pub async fn delete_event(
    server: &GrimodexServer,
    params: EventIdParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let event_id = params.event_id.trim().to_string();
    if event_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "event_id must not be empty",
            None,
        ));
    }
    let request_id = params.request_id.trim();
    let payload = grimodex_db::agent_writes::AgentEventIdPayload {
        project_id: server.project_id(),
        session_id: server.session_id.clone(),
        surface: Some("mcp".to_string()),
        event_id: event_id.clone(),
        base_version: params.base_version,
        expected: None,
    };
    // 出来事が在れば、同じ要求の照合は writer が同じ照合を先に行う。
    // 消えた後だけ、保存された結果で返す（同じ要求の再送は、消えた後でも同じ結果）。
    if !event_visible_for_write(server, &event_id)? {
        if !request_id.is_empty() {
            if let Some(replayed) = grimodex_db::agent_writes::agent_event_delete_replay(
                &server.conn,
                &payload,
                request_id,
            )
            .map_err(internal_err)?
            {
                return ok_json(&replayed);
            }
        }
        return Err(ErrorData::invalid_params("event not found", None));
    }
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_event_delete_with_request_impl(
        &server.conn,
        payload,
        Some(request_id),
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SceneEventParams {
    /// Stable logical request id. Reuse it only when retrying this link write.
    pub request_id: String,
    /// The scene id (required).
    pub scene_id: String,
    /// The event id (required).
    pub event_id: String,
}

pub async fn stamp_scene_event(
    server: &GrimodexServer,
    params: SceneEventParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let scene_id = params.scene_id.trim().to_string();
    let event_id = params.event_id.trim().to_string();
    if scene_id.is_empty() || event_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "scene_id and event_id are required",
            None,
        ));
    }
    ensure_event_visible_for_write(server, &event_id)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_scene_event_mutate_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentSceneEventPayload {
            request_id: request_id.to_string(),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            scene_id,
            event_id,
            expected: None,
        },
        true,
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

pub async fn unstamp_scene_event(
    server: &GrimodexServer,
    params: SceneEventParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let scene_id = params.scene_id.trim().to_string();
    let event_id = params.event_id.trim().to_string();
    if scene_id.is_empty() || event_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "scene_id and event_id are required",
            None,
        ));
    }
    ensure_event_visible_for_write(server, &event_id)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_scene_event_mutate_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentSceneEventPayload {
            request_id: request_id.to_string(),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            scene_id,
            event_id,
            expected: None,
        },
        false,
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SetParticipantsParams {
    /// Stable logical request id. Reuse it only when retrying this replacement.
    pub request_id: String,
    /// The event id (required).
    pub event_id: String,
    /// Required aggregate OCC token returned by create/list/detail/the previous write.
    pub base_version: i64,
    /// The full replacement set of participant codex ids.
    pub codex_entry_ids: Vec<String>,
}

pub async fn set_event_participants(
    server: &GrimodexServer,
    params: SetParticipantsParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let event_id = params.event_id.trim().to_string();
    if event_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "event_id must not be empty",
            None,
        ));
    }
    ensure_event_visible_for_write(server, &event_id)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_event_set_participants_with_request_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentEventParticipantsPayload {
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            event_id,
            base_version: params.base_version,
            codex_entry_ids: params.codex_entry_ids,
            participant_roles: None,
        },
        Some(request_id),
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct EventRelationParams {
    /// Stable logical request id. Reuse it only when retrying this relation write.
    pub request_id: String,
    /// Cause event id (required).
    pub cause_event_id: String,
    /// Effect event id (required).
    pub effect_event_id: String,
}

pub async fn add_event_relation(
    server: &GrimodexServer,
    params: EventRelationParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let cause = params.cause_event_id.trim().to_string();
    let effect = params.effect_event_id.trim().to_string();
    if cause.is_empty() || effect.is_empty() {
        return Err(ErrorData::invalid_params(
            "cause_event_id and effect_event_id are required",
            None,
        ));
    }
    if cause == effect {
        return Err(ErrorData::invalid_params(
            "self-loop event relation forbidden",
            None,
        ));
    }
    ensure_event_visible_for_write(server, &cause)?;
    ensure_event_visible_for_write(server, &effect)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_event_relation_mutate_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentEventRelationPayload {
            request_id: request_id.to_string(),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            cause_event_id: cause,
            effect_event_id: effect,
            expected: None,
        },
        true,
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

pub async fn remove_event_relation(
    server: &GrimodexServer,
    params: EventRelationParams,
) -> Result<CallToolResult, ErrorData> {
    ensure_write_allowed(server)?;
    let cause = params.cause_event_id.trim().to_string();
    let effect = params.effect_event_id.trim().to_string();
    if cause.is_empty() || effect.is_empty() {
        return Err(ErrorData::invalid_params(
            "cause_event_id and effect_event_id are required",
            None,
        ));
    }
    if cause == effect {
        return Err(ErrorData::invalid_params(
            "self-loop event relation forbidden",
            None,
        ));
    }
    ensure_event_visible_for_write(server, &cause)?;
    ensure_event_visible_for_write(server, &effect)?;
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let outcome = grimodex_db::agent_writes::agent_event_relation_mutate_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentEventRelationPayload {
            request_id: request_id.to_string(),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            cause_event_id: cause,
            effect_event_id: effect,
            expected: None,
        },
        false,
    )
    .map_err(internal_err)?;
    ok_json(&outcome)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use rusqlite::params;
    use std::collections::HashSet;

    const FULL_POLICY: &str = r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#;

    /// Writable (or readonly) server over the shared fixture with projects
    /// p1 (active) and p2 (the XPROJ "other" project) use an explicit full
    /// policy; licensing is off in tests.
    fn make_server(readonly: bool) -> GrimodexServer {
        make_server_with_scope(readonly, false)
    }

    fn make_server_with_scope(readonly: bool, all_projects: bool) -> GrimodexServer {
        let conn = make_simple_db();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            [FULL_POLICY],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects (id, title) VALUES ('p2', 'Other')",
            [],
        )
        .unwrap();
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            all_projects,
            readonly,
            "sess-mcp".to_string(),
            policy,
        )
    }

    fn seed_event(server: &GrimodexServer, project: &str, id: &str, title: &str, ordinal: &str) {
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO events (id, project_id, title, ordinal, kind, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'generic', datetime('now'), datetime('now'))",
            params![id, project, title, ordinal],
        )
        .unwrap();
        for field_path in [
            "/title",
            "/note",
            "/detail",
            "/ordinal",
            "/primaryCodexId",
            "/laneGroup",
            "/locationCodexId",
            "/startTime",
            "/endTime",
            "/startMinute",
            "/endMinute",
            "/startGranularity",
            "/endGranularity",
            "/precision",
            "/kind",
            "/secret",
            "/revealSceneId",
            "/participants",
            "/sceneIds",
            "/relations",
        ] {
            conn.execute(
                "INSERT INTO narrative_field_authority
                    (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
                 VALUES (?1, 'event', ?2, ?3, 'ai', datetime('now'))",
                params![project, id, field_path],
            )
            .unwrap();
        }
    }

    fn seed_scene(server: &GrimodexServer, project: &str, id: &str) {
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
             VALUES (?1, ?2, 'scene', 'Scene', 'a0')",
            params![id, project],
        )
        .unwrap();
    }

    fn seed_codex(server: &GrimodexServer, project: &str, id: &str) {
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name) VALUES (?1, ?2, ?1)",
            params![id, project],
        )
        .unwrap();
    }

    /// Extract the tool's JSON payload (CallToolResult.content[0].text), parsed.
    fn result_json(res: &CallToolResult) -> serde_json::Value {
        let v = serde_json::to_value(res).unwrap();
        let text = v["content"][0]["text"].as_str().expect("text content");
        serde_json::from_str(text).expect("valid json")
    }

    fn result_text(res: &CallToolResult) -> String {
        serde_json::to_value(res).unwrap()["content"][0]["text"]
            .as_str()
            .expect("text content")
            .to_string()
    }

    fn scalar(server: &GrimodexServer, sql: &str, p: &str) -> i64 {
        let conn = server.conn.lock().unwrap();
        conn.query_row(sql, params![p], |r| r.get(0)).unwrap()
    }

    fn event_write_counts(server: &GrimodexServer) -> (i64, i64, i64) {
        let conn = server.conn.lock().unwrap();
        conn.query_row(
            "SELECT (SELECT COUNT(*) FROM events),
                    (SELECT COUNT(*) FROM undo_journal),
                    (SELECT COUNT(*) FROM change_events)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
    }

    fn event_write_state(server: &GrimodexServer, event_id: &str) -> serde_json::Value {
        let conn = server.conn.lock().unwrap();
        let event: String = conn
            .query_row(
                "SELECT json_object(
                    'id', id, 'title', title, 'version', version,
                    'primaryCodexId', primary_codex_id,
                    'locationCodexId', location_codex_id
                 ) FROM events WHERE id = ?1",
                params![event_id],
                |row| row.get(0),
            )
            .unwrap();
        let mut statement = conn
            .prepare(
                "SELECT codex_entry_id, role FROM event_participants
                 WHERE event_id = ?1 ORDER BY codex_entry_id",
            )
            .unwrap();
        let participants: Vec<(String, Option<String>)> = statement
            .query_map(params![event_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        serde_json::json!({"event": event, "participants": participants})
    }

    fn seed_codex_reference_visibility(server: &GrimodexServer) {
        for id in ["hidden-base", "unknown-override", "hidden-phase", "visible"] {
            seed_codex(server, "p1", id);
        }
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'hidden-base'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE codex_entries SET context_mode = 'mentioned' WHERE id = 'unknown-override'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE codex_entries SET context_mode = 'always'
             WHERE id IN ('hidden-phase', 'visible')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
             VALUES ('hidden-phase-row', 'hidden-phase', '', 'hidden')",
            [],
        )
        .unwrap();
        conn.execute_batch("PRAGMA ignore_check_constraints = ON")
            .unwrap();
        conn.execute(
            "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
             VALUES ('unknown-override-row', 'unknown-override', '', 'future-mode')",
            [],
        )
        .unwrap();
        conn.execute_batch("PRAGMA ignore_check_constraints = OFF")
            .unwrap();
    }

    fn assert_same_mcp_error(actual: &ErrorData, missing: &ErrorData) {
        assert_eq!(actual.code, missing.code);
        assert_eq!(actual.message, missing.message);
    }

    fn set_secret(server: &GrimodexServer, id: &str) {
        let conn = server.conn.lock().unwrap();
        conn.execute("UPDATE events SET secret = 1 WHERE id = ?1", params![id])
            .unwrap();
    }

    async fn assert_event_write_tools_reject_id(server: &GrimodexServer, event_id: &str) {
        let request_id = || uuid::Uuid::new_v4().to_string();
        assert!(
            update_event(
                server,
                UpdateEventParams {
                    request_id: request_id(),
                    event_id: event_id.to_string(),
                    base_version: 0,
                    title: Some(Some("invalid".into())),
                    note: None,
                    kind: None,
                    primary_codex_id: None,
                    location_codex_id: None,
                    precision: None,
                start_time: None,
                    end_time: None,
                    start_minute: None,
                    end_minute: None,
                    start_granularity: None,
                    end_granularity: None,
                    secret: None,
                    reveal_scene_id: None,
                }
            )
            .await
            .is_err(),
            "update must reject {event_id}"
        );
        assert!(
            delete_event(
                server,
                EventIdParams {
                    request_id: request_id(),
                    event_id: event_id.to_string(),
                    base_version: 0,
                }
            )
            .await
            .is_err(),
            "delete must reject {event_id}"
        );
        assert!(
            stamp_scene_event(
                server,
                SceneEventParams {
                    request_id: request_id(),
                    scene_id: "s1".into(),
                    event_id: event_id.to_string(),
                }
            )
            .await
            .is_err(),
            "stamp must reject {event_id}"
        );
        assert!(
            unstamp_scene_event(
                server,
                SceneEventParams {
                    request_id: request_id(),
                    scene_id: "s1".into(),
                    event_id: event_id.to_string(),
                }
            )
            .await
            .is_err(),
            "unstamp must reject {event_id}"
        );
        assert!(
            set_event_participants(
                server,
                SetParticipantsParams {
                    request_id: request_id(),
                    event_id: event_id.to_string(),
                    base_version: 0,
                    codex_entry_ids: Vec::new(),
                }
            )
            .await
            .is_err(),
            "participant replacement must reject {event_id}"
        );
        for (cause_event_id, effect_event_id) in [(event_id, "valid"), ("valid", event_id)] {
            let relation = || EventRelationParams {
                request_id: request_id(),
                cause_event_id: cause_event_id.to_string(),
                effect_event_id: effect_event_id.to_string(),
            };
            assert!(add_event_relation(server, relation()).await.is_err());
            assert!(remove_event_relation(server, relation()).await.is_err());
        }
    }

    #[test]
    fn event_mutation_params_require_base_version() {
        assert!(
            serde_json::from_value::<UpdateEventParams>(serde_json::json!({
                "event_id": "e1"
            }))
            .is_err(),
            "update_event must reject a missing base_version"
        );
        assert!(
            serde_json::from_value::<EventIdParams>(serde_json::json!({
                "event_id": "e1"
            }))
            .is_err(),
            "delete_event must reject a missing base_version"
        );
        assert!(
            serde_json::from_value::<SetParticipantsParams>(serde_json::json!({
                "event_id": "e1",
                "codex_entry_ids": []
            }))
            .is_err(),
            "set_event_participants must reject a missing base_version"
        );
    }

    #[test]
    fn event_write_schema_hides_secret_and_exposes_reveal_scene_id() {
        let create_schema =
            serde_json::to_value(schemars::schema_for!(CreateEventParams)).unwrap();
        assert_eq!(
            create_schema["required"],
            serde_json::json!(["request_id", "title"])
        );
        assert_eq!(
            create_schema["$defs"]["PrecisionSchema"]["enum"],
            serde_json::json!(["exact", "approx", "unknown"])
        );
        assert_eq!(
            create_schema["$defs"]["CreateGranularitySchema"]["enum"],
            serde_json::json!(["none", "season", "year", "month", "day", "time"])
        );
        for schema in [
            create_schema,
            serde_json::to_value(schemars::schema_for!(UpdateEventParams)).unwrap(),
        ] {
            let properties = schema["properties"]
                .as_object()
                .expect("generated JSON schema properties");
            assert!(!properties.contains_key("secret"));
            assert!(properties.contains_key("reveal_scene_id"));
            assert!(!properties.contains_key("revealSceneId"));
        }

        let parsed: CreateEventParams = serde_json::from_value(serde_json::json!({
            "request_id": "legacy-secret",
            "title": "Event",
            "secret": true,
            "reveal_scene_id": "scene"
        }))
        .expect("deprecated secret input remains readable");
        assert_eq!(parsed.secret, Some(true));
        assert_eq!(parsed.reveal_scene_id.as_deref(), Some("scene"));
    }

    #[test]
    fn event_update_nullable_fields_schema_is_unchanged() {
        use serde_json::json;

        let schema = serde_json::to_value(schemars::schema_for!(UpdateEventParams)).unwrap();
        assert_eq!(
            schema["required"],
            json!(["request_id", "event_id", "base_version"])
        );
        let reference = json!({
            "description": "Omit to leave unchanged or pass an empty string to clear. Author-entered values are kept on all-projects connections and can be cleared on write-enabled connections pinned to one project; explicit locks always hold.",
            "type": ["string", "null"]
        });
        let expected = json!({
            "title": {"type": ["string", "null"]},
            "note": {"type": ["string", "null"]},
            "kind": {"type": ["string", "null"]},
            "primary_codex_id": reference,
            "location_codex_id": reference,
            "start_time": {"type": ["integer", "null"], "format": "int64", "default": null},
            "end_time": {"type": ["integer", "null"], "format": "int64"},
            "start_minute": {
                "description": "Start time of day in minutes (0-1439, 24h clock).",
                "type": ["integer", "null"], "format": "int64"
            },
            "end_minute": {
                "description": "End time of day in minutes (0-1439, 24h clock).",
                "type": ["integer", "null"], "format": "int64"
            },
            "start_granularity": {
                "description": "Start date precision: 'season'|'year'|'month'|'day'|'time'; 'none' is not allowed.",
                "anyOf": [{"$ref": "#/$defs/StartGranularitySchema"}, {"type": "null"}]
            },
            "end_granularity": {
                "description": "End date precision: 'none'|'season'|'year'|'month'|'day'|'time'.",
                "type": ["string", "null"]
            },
            "precision": {
                "description": "Optional date confidence: exact, approx, or unknown.",
                "anyOf": [{"$ref": "#/$defs/PrecisionSchema"}, {"type": "null"}]
            },
            "reveal_scene_id": {
                "description": "Optional scene ID to save as the event's disclosure scene. Omit to leave unchanged or pass an empty string to clear.",
                "type": ["string", "null"]
            }
        });
        for (field, value) in expected.as_object().unwrap() {
            assert_eq!(&schema["properties"][field], value, "{field}");
        }
    }

    #[test]
    fn event_update_schema_describes_clearing_refs() {
        let schema = serde_json::to_value(schemars::schema_for!(UpdateEventParams)).unwrap();
        let expected = "Omit to leave unchanged or pass an empty string to clear. Author-entered values are kept on all-projects connections and can be cleared on write-enabled connections pinned to one project; explicit locks always hold.";
        for field in ["primary_codex_id", "location_codex_id"] {
            let description = schema["properties"][field]["description"].as_str();
            assert!(
                description.is_some_and(|text| text.contains(expected)),
                "{field}"
            );
        }
    }

    #[test]
    fn update_event_distinguishes_omitted_start_time_from_null() {
        let omitted: UpdateEventParams = serde_json::from_value(serde_json::json!({
            "request_id": "update-omitted",
            "event_id": "e1",
            "base_version": 0
        }))
        .expect("omitted start_time remains an unchanged field");
        assert_eq!(omitted.start_time, None);
        let cleared: UpdateEventParams = serde_json::from_value(serde_json::json!({
            "request_id": "update-null",
            "event_id": "e1",
            "base_version": 0,
            "start_time": null
        }))
        .expect("explicit null is preserved for validation");
        assert_eq!(cleared.start_time, Some(None));
    }

    async fn assert_null_update_rejected(field: &str, expected: &str, with_change: bool) {
        use serde_json::json;

        let server = make_server(false);
        seed_codex(&server, "p1", "hero");
        seed_codex(&server, "p1", "place");
        seed_scene(&server, "p1", "scene");
        let created = create_event(
            &server,
            serde_json::from_value(json!({
                "request_id": "create", "title": "Before", "note": "Note", "kind": "generic",
                "primary_codex_id": "hero", "location_codex_id": "place",
                "start_time": 1, "end_time": 2, "start_minute": 60, "end_minute": 120,
                "start_granularity": "time", "end_granularity": "time",
                "precision": "exact", "reveal_scene_id": "scene"
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        let event = result_json(&created);
        let detail = || {
            get_event_detail(
                &server,
                GetEventDetailParams {
                    event_id: event["id"].as_str().unwrap().into(),
                    scene_id: None,
                },
            )
        };
        let before = result_json(&detail().await.unwrap());
        let counts = event_write_counts(&server);
        let mut input = json!({
            "request_id": "update", "event_id": event["id"], "base_version": event["version"],
            (field): null
        });
        if with_change {
            input[if field == "title" { "note" } else { "title" }] = json!("Changed");
        }
        let error = update_event(&server, serde_json::from_value(input).unwrap())
            .await
            .unwrap_err();
        assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert_eq!(
            error.message,
            format!(
                "invalid args `{field}` for command `agent_event_update`: expected a {expected}"
            )
        );
        assert_eq!(result_json(&detail().await.unwrap()), before);
        assert_eq!(event_write_counts(&server), counts);
    }

    #[tokio::test]
    async fn update_event_rejects_null_title() {
        assert_null_update_rejected("title", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_note() {
        assert_null_update_rejected("note", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_kind() {
        assert_null_update_rejected("kind", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_primary_codex_id() {
        assert_null_update_rejected("primary_codex_id", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_location_codex_id() {
        assert_null_update_rejected("location_codex_id", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_end_time() {
        assert_null_update_rejected("end_time", "number", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_start_minute() {
        assert_null_update_rejected("start_minute", "number", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_end_minute() {
        assert_null_update_rejected("end_minute", "number", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_start_granularity() {
        assert_null_update_rejected("start_granularity", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_end_granularity() {
        assert_null_update_rejected("end_granularity", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_precision() {
        assert_null_update_rejected("precision", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_reveal_scene_id() {
        assert_null_update_rejected("reveal_scene_id", "string", true).await;
    }

    #[tokio::test]
    async fn update_event_rejects_null_only_patch() {
        assert_null_update_rejected("note", "string", false).await;
    }

    #[tokio::test]
    async fn chronicle_event_writes_allow_undated_create_but_reject_date_clearing() {
        let server = make_server(false);
        let create = |start_time, precision: Option<&str>, start_granularity: Option<&str>| {
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Undated".into(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                start_time,
                precision: precision.map(str::to_string),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: start_granularity.map(str::to_string),
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            }
        };
        let created = create_event(&server, create(None, None, None)).await.unwrap();
        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: result_json(&created)["id"].as_str().unwrap().to_string(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        let saved = result_json(&detail);
        assert_eq!(saved["startTime"], serde_json::Value::Null);
        assert_eq!(saved["startGranularity"], "none");
        assert_eq!(saved["precision"], "unknown");
        create_event(&server, create(None, Some("exact"), Some("none")))
            .await
            .unwrap();
        assert!(create_event(&server, create(None, None, Some("day")))
            .await
            .is_err());
        let mut end_only = create(None, None, None);
        end_only.end_time = Some(0);
        assert!(create_event(&server, end_only).await.is_err());
        assert!(create_event(&server, create(None, Some("invalid"), None))
            .await
            .is_err());
        assert!(create_event(&server, create(Some(1), None, None))
            .await
            .is_err());
        assert!(create_event(&server, create(Some(1), Some("exact"), Some("none")))
            .await
            .is_err());

        let update = |start_time| UpdateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: "missing-event".into(),
            base_version: 0,
            title: None,
            note: None,
            kind: None,
            primary_codex_id: None,
            location_codex_id: None,
            start_time,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            precision: None,
            secret: None,
            reveal_scene_id: None,
        };
        let error = update_event(&server, update(Some(None)))
            .await
            .expect_err("null date cannot clear an event date");
        assert_eq!(error.message, CHRONICLE_EVENT_DATE_REQUIRED);
        let error = update_event(
            &server,
            UpdateEventParams {
                start_granularity: Some(Some("none".into())),
                ..update(None)
            },
        )
        .await
        .expect_err("none granularity cannot clear an event date");
        assert_eq!(error.message, CHRONICLE_EVENT_DATE_REQUIRED);
    }

    #[tokio::test]
    async fn n4a_mcp_tool_distinguishes_changed_and_repeated_precision() {
        let policy = r#"{"preset":"custom","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"knowledgeWrite":true}}"#;
        let server = GrimodexServer::new(
            rusqlite::Connection::open_in_memory().unwrap(),
            "p1".into(),
            false,
            false,
            "session".into(),
            grimodex_core::policy::parse_policy_json(policy).toggles,
        );
        server.conn.migrate().unwrap();
        server.conn.with_conn(|conn| {
            conn.execute("INSERT INTO projects (id, ai_policy) VALUES ('p1', ?1)", [policy])?;
            Ok(())
        }).unwrap();
        seed_event(&server, "p1", "legacy", "before", "a0");
        server.conn.with_conn(|conn| {
            conn.execute("UPDATE narrative_field_authority SET owner_kind = 'human', explicit_lock = 1,
                version = 4, updated_at = 'locked' WHERE entity_id = 'legacy' AND field_path = '/precision'", [])?;
            Ok(())
        }).unwrap();
        let input = |id: &str, precision: &str| serde_json::from_value(serde_json::json!({
            "request_id": id, "event_id": "legacy", "base_version": 0, "precision": precision
        })).unwrap();
        let error = update_event(&server, input("changed", "approx")).await.unwrap_err();
        assert_eq!(error.message, CHRONICLE_EVENT_DATE_REQUIRED);
        update_event(&server, input("same", "exact")).await.expect_err("no field changed");
        let mut edit = input("title", "exact");
        edit.title = Some(Some("after".into()));
        update_event(&server, edit).await.expect("edit only the title");
        server.conn.with_conn(|conn| {
            let state: bool = conn.query_row(
                "SELECT title = 'after' AND start_time IS NULL AND precision = 'exact' AND version = 1 AND date_origin IS NULL
                 FROM events WHERE id = 'legacy'", [], |r| r.get(0))?;
            assert!(state);
            let owners: (i64, i64) = conn.query_row(
                "SELECT sum(owner_kind = 'system'), sum(field_path = '/precision' AND owner_kind = 'human'
                 AND explicit_lock = 1 AND version = 4 AND updated_at = 'locked')
                 FROM narrative_field_authority WHERE entity_id = 'legacy'", [], |r| Ok((r.get(0)?, r.get(1)?)))?;
            assert_eq!(owners, (0, 1));
            Ok(())
        }).unwrap();
    }

    #[tokio::test]
    async fn create_event_rejects_secret_true_without_writing() {
        let server = make_server(false);
        let before = event_write_counts(&server);
        let error = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Rejected secret".into(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: Some(true),
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .expect_err("secret=true must be an explicit input error");
        assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert_eq!(
            error.message,
            "secret is no longer supported: events cannot be hidden from the AI"
        );
        assert_eq!(event_write_counts(&server), before);
    }

    #[tokio::test]
    async fn create_event_ignores_secret_false() {
        let server = make_server(false);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Visible".into(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: Some(false),
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .expect("secret=false is ignored");
        let id = result_json(&res)["id"].as_str().unwrap().to_string();
        assert_eq!(
            scalar(&server, "SELECT secret FROM events WHERE id = ?1", &id),
            0
        );
    }

    #[tokio::test]
    async fn update_event_rejects_secret_true_without_writing() {
        let server = make_server(false);
        seed_event(&server, "p1", "secret-rejected", "Before", "a0");
        let before = event_write_counts(&server);
        let error = update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "secret-rejected".into(),
                base_version: 0,
                title: Some(Some("Rejected update".into())),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: None,
                start_time: None,
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: Some(true),
                reveal_scene_id: None,
            },
        )
        .await
        .expect_err("secret=true must be an explicit input error");
        assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert_eq!(
            error.message,
            "secret is no longer supported: events cannot be hidden from the AI"
        );
        assert_eq!(event_write_counts(&server), before);
        assert_eq!(
            scalar(
                &server,
                "SELECT version FROM events WHERE id = ?1",
                "secret-rejected"
            ),
            0
        );
    }

    #[tokio::test]
    async fn update_event_ignores_secret_false() {
        // N4a で確度を approx に変更できるよう、試験用の出来事に開始日を設定する。
        let server = make_server(false);
        seed_event(&server, "p1", "secret-false", "Before", "a0");
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE events SET start_time = 5, start_granularity = 'day' WHERE id = ?1",
                ["secret-false"],
            )
            .unwrap();
        update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "secret-false".into(),
                base_version: 0,
                title: Some(Some("After".into())),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some(Some("approx".into())),
                start_time: None,
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: Some(false),
                reveal_scene_id: None,
            },
        )
        .await
        .expect("secret=false is ignored");
        assert_eq!(
            scalar(
                &server,
                "SELECT secret FROM events WHERE id = ?1",
                "secret-false"
            ),
            0
        );
        assert_eq!(
            scalar(
                &server,
                "SELECT version FROM events WHERE id = ?1",
                "secret-false"
            ),
            1
        );
        let precision: String = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT precision FROM events WHERE id = ?1",
                ["secret-false"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(precision, "approx");
    }

    // ── Secret-flagged Chronicle events remain visible and writable ───────────

    #[tokio::test]
    async fn secret_event_visible_in_reads_and_writable() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        seed_codex(&server, "p1", "a1");
        seed_event(&server, "p1", "pub", "Public", "a0");
        seed_event(&server, "p1", "sec", "Secret event", "a1");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'a1', start_time = 5, start_granularity = 'day' WHERE id = 'sec'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES ('s1', 'sec')",
                [],
            )
            .unwrap();
        }
        set_secret(&server, "sec");

        // All four read tools include the event despite its stored secret flag.
        let listed = list_events(&server, ListEventsParams { kind: None, scene_id: None })
            .await
            .unwrap();
        let ids: Vec<String> = result_json(&listed)["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap().to_string())
            .collect();
        assert!(ids.contains(&"pub".to_string()));
        assert!(
            ids.contains(&"sec".to_string()),
            "secret event must be listed"
        );

        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: "sec".into(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(result_json(&detail)["id"], "sec");

        let timeline = get_character_timeline(
            &server,
            GetCharacterTimelineParams {
                codex_id: "a1".into(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        assert!(result_json(&timeline)["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["id"] == "sec"));

        let state = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".into()),
            },
        )
        .await
        .unwrap();
        assert!(result_json(&state)["recentEvents"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["eventId"] == "sec"));

        let upd = update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "sec".into(),
                base_version: 0,
                title: Some(Some("Updated secret event".into())),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: None,
                start_time: None,
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
            },
        )
        .await;
        let updated_version = result_json(&upd.unwrap())["version"]
            .as_i64()
            .expect("update returns the next baseVersion");
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM events WHERE id = ?1 AND title = 'Updated secret event'",
                "sec"
            ),
            1
        );
        assert_eq!(
            scalar(&server, "SELECT secret FROM events WHERE id = ?1", "sec"),
            1
        );

        let del = delete_event(
            &server,
            EventIdParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "sec".into(),
                base_version: updated_version,
            },
        )
        .await;
        assert!(del.is_ok(), "delete on a secret event must succeed");
        assert_eq!(
            scalar(&server, "SELECT COUNT(*) FROM events WHERE id = ?1", "sec"),
            0
        );
    }

    #[tokio::test]
    async fn create_event_persists_reveal_scene_id() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Hidden".into(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: Some("s1".into()),
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .unwrap();
        let result = result_json(&res);
        assert_eq!(
            result["version"], 1,
            "create must return the token for the next write"
        );
        let id = result["id"].as_str().unwrap().to_string();
        let conn = server.conn.lock().unwrap();
        let (secret, reveal): (i64, Option<String>) = conn
            .query_row(
                "SELECT secret, reveal_scene_id FROM events WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(secret, 0, "event secret defaults to visible");
        assert_eq!(reveal.as_deref(), Some("s1"), "create must persist reveal");
    }

    // ── XPROJ read regression ────────────────────────────────────────────────

    #[tokio::test]
    async fn list_events_is_project_scoped() {
        let server = make_server(false);
        seed_event(&server, "p1", "mine", "Mine", "a0");
        seed_event(&server, "p2", "theirs", "Theirs", "a1");

        let res = list_events(&server, ListEventsParams { kind: None, scene_id: None })
            .await
            .unwrap();
        let json = result_json(&res);
        let events = json["events"].as_array().unwrap();
        assert_eq!(events.len(), 1, "only p1's event is visible");
        assert_eq!(events[0]["id"], "mine");
        assert_eq!(
            events[0]["version"], 0,
            "list must expose the Event OCC token"
        );
    }

    #[tokio::test]
    async fn chronicle_read_tools_mark_reveal_scenes_by_active_reading_order() {
        let server = make_server(false);
        seed_codex(&server, "p1", "hero");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title, sort_order)
                 VALUES ('before', 'p1', NULL, 'scene', 'Before', 'a0'),
                        ('reveal', 'p1', NULL, 'scene', 'Reveal', 'a1'),
                        ('after', 'p1', NULL, 'scene', 'After', 'a2'),
                        ('foreign', 'p2', NULL, 'scene', 'Foreign', 'a3'),
                        ('archived', 'p1', NULL, 'scene', 'Archived', 'a4'),
                        ('archived-folder', 'p1', NULL, 'folder', 'Archived folder', 'a5'),
                        ('archived-child', 'p1', 'archived-folder', 'scene', 'Archived child', 'a0');
                 UPDATE tree_nodes SET archived_at = datetime('now') WHERE id IN ('archived', 'archived-folder');",
            )
            .unwrap();
        }
        seed_event(&server, "p1", "marked", "Marked", "a0");
        seed_event(&server, "p1", "archived-mark", "Archived mark", "a1");
        seed_event(&server, "p1", "plain", "Plain", "a2");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero', reveal_scene_id = 'reveal' WHERE id = 'marked'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero', reveal_scene_id = 'archived' WHERE id = 'archived-mark'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero' WHERE id = 'plain'",
                [],
            )
            .unwrap();
        }

        let cases = [
            (Some("before"), Some(false), false),
            (Some("reveal"), Some(true), false),
            (Some("after"), Some(true), false),
            (None, None, false),
            (Some(""), None, false),
            (Some("missing"), None, true),
            (Some("foreign"), None, true),
            (Some("archived"), None, true),
            (Some("archived-child"), None, true),
        ];
        for (scene_id, judged, note_expected) in cases {
            let scene_id = scene_id.map(str::to_string);
            let listed = result_json(
                &list_events(
                    &server,
                    ListEventsParams {
                        kind: None,
                        scene_id: scene_id.clone(),
                    },
                )
                .await
                .unwrap(),
            );
            let list_event = listed["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|event| event["id"] == "marked")
                .unwrap();
            assert_eq!(list_event["revealScene"]["id"], "reveal");
            assert_eq!(list_event["revealScene"]["title"], "Reveal");
            if let Some(expected) = judged {
                assert_eq!(list_event["revealScene"]["revealedToReader"], expected);
            } else {
                assert!(list_event["revealScene"].get("revealedToReader").is_none());
            }
            assert_eq!(
                listed["revealSceneNote"].as_str(),
                note_expected.then_some(REVEAL_SCENE_NOTE)
            );
            for event_id in ["archived-mark", "plain"] {
                let event = listed["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|event| event["id"] == event_id)
                    .unwrap();
                assert!(event.get("revealScene").is_none(), "{event_id}");
            }

            let detail = result_json(
                &get_event_detail(
                    &server,
                    GetEventDetailParams {
                        event_id: "marked".into(),
                        scene_id: scene_id.clone(),
                    },
                )
                .await
                .unwrap(),
            );
            assert_eq!(detail["revealScene"]["id"], "reveal");
            assert_eq!(detail["revealScene"]["title"], "Reveal");
            if let Some(expected) = judged {
                assert_eq!(detail["revealScene"]["revealedToReader"], expected);
            } else {
                assert!(detail["revealScene"].get("revealedToReader").is_none());
            }
            assert_eq!(
                detail["revealSceneNote"].as_str(),
                note_expected.then_some(REVEAL_SCENE_NOTE)
            );

            let timeline = result_json(
                &get_character_timeline(
                    &server,
                    GetCharacterTimelineParams {
                        codex_id: "hero".into(),
                        scene_id,
                    },
                )
                .await
                .unwrap(),
            );
            let timeline_event = timeline["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|event| event["id"] == "marked")
                .unwrap();
            assert_eq!(timeline_event["revealScene"]["id"], "reveal");
            assert_eq!(timeline_event["revealScene"]["title"], "Reveal");
            if let Some(expected) = judged {
                assert_eq!(timeline_event["revealScene"]["revealedToReader"], expected);
            } else {
                assert!(timeline_event["revealScene"].get("revealedToReader").is_none());
            }
            assert_eq!(
                timeline["revealSceneNote"].as_str(),
                note_expected.then_some(REVEAL_SCENE_NOTE)
            );
        }

        let filtered = result_json(
            &list_events(
                &server,
                ListEventsParams {
                    kind: Some("birth".into()),
                    scene_id: Some("missing".into()),
                },
            )
            .await
            .unwrap(),
        );
        assert!(filtered["events"].as_array().unwrap().is_empty());
        assert!(filtered.get("revealSceneNote").is_none());
    }

    #[tokio::test]
    async fn unmarked_events_keep_their_json_bytes_and_invalid_scene_without_marks_has_no_note() {
        let server = make_server(false);
        seed_codex(&server, "p1", "hero");
        seed_event(&server, "p1", "plain", "Plain", "a0");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero' WHERE id = 'plain'",
                [],
            )
            .unwrap();
        }

        let listed = list_events(
            &server,
            ListEventsParams {
                kind: None,
                scene_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            result_text(&listed),
            "{\n  \"events\": [\n    {\n      \"id\": \"plain\",\n      \"title\": \"Plain\",\n      \"kind\": \"generic\",\n      \"ordinal\": \"a0\",\n      \"version\": 0,\n      \"startTime\": null,\n      \"startDate\": null,\n      \"primaryCharacter\": \"hero\",\n      \"precision\": \"unknown\"\n    }\n  ]\n}"
        );

        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: "plain".into(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            result_text(&detail),
            "{\n  \"id\": \"plain\",\n  \"title\": \"Plain\",\n  \"note\": null,\n  \"kind\": \"generic\",\n  \"ordinal\": \"a0\",\n  \"version\": 0,\n  \"startTime\": null,\n  \"endTime\": null,\n  \"startMinute\": null,\n  \"endMinute\": null,\n  \"startGranularity\": \"none\",\n  \"endGranularity\": \"none\",\n  \"startDate\": null,\n  \"endDate\": null,\n  \"precision\": \"unknown\",\n  \"primaryCharacter\": \"hero\",\n  \"location\": null,\n  \"participants\": [],\n  \"scenes\": [],\n  \"relations\": []\n}"
        );

        let timeline = get_character_timeline(
            &server,
            GetCharacterTimelineParams {
                codex_id: "hero".into(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            result_text(&timeline),
            "{\n  \"character\": \"hero\",\n  \"events\": [\n    {\n      \"id\": \"plain\",\n      \"title\": \"Plain\",\n      \"kind\": \"generic\",\n      \"ordinal\": \"a0\",\n      \"startTime\": null,\n      \"ageAtEvent\": null,\n      \"precision\": \"unknown\"\n    }\n  ]\n}"
        );

        let invalid_scene_without_marks = list_events(
            &server,
            ListEventsParams {
                kind: None,
                scene_id: Some("missing".into()),
            },
        )
        .await
        .unwrap();
        assert!(result_json(&invalid_scene_without_marks)
            .get("revealSceneNote")
            .is_none());
    }

    #[tokio::test]
    async fn list_and_detail_include_formatted_dates() {
        let server = make_server(false);
        {
            let conn = server.conn.lock().unwrap();
            let months = (1..=12)
                .map(|i| format!("{{\"name\":\"{i}月\",\"days\":30}}"))
                .collect::<Vec<_>>()
                .join(",");
            conn.execute(
                "INSERT INTO project_calendar (project_id, days_per_year, season_boundaries, \
                 start_year, months, weekday_names, weekday_start_index, leap_rule, age_reckoning) \
                 VALUES ('p1', 360, '[]', 1000, ?1, '[]', 0, '{\"kind\":\"none\"}', 'full')",
                params![format!("[{months}]")],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind, start_time, \
                 start_granularity, end_time, end_granularity, created_at, updated_at) \
                 VALUES ('e1', 'p1', '祭', 'a0', 'generic', 0, 'day', 90, 'day', \
                 datetime('now'), datetime('now'))",
                [],
            )
            .unwrap();
        }
        // list_events: startDate is calendar-formatted.
        let listed = list_events(&server, ListEventsParams { kind: None, scene_id: None })
            .await
            .unwrap();
        let lj = result_json(&listed);
        assert!(
            lj["events"][0]["startDate"]
                .as_str()
                .unwrap()
                .contains("1000年"),
            "list_events startDate should be calendar-formatted"
        );
        // get_event_detail: both startDate and endDate (day 90 = 1000年4月1日).
        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: "e1".to_string(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        let dj = result_json(&detail);
        assert!(dj["startDate"].as_str().unwrap().contains("1000年"));
        assert_eq!(dj["endDate"].as_str().unwrap(), "1000年4月1日");
    }

    #[tokio::test]
    async fn get_event_detail_returns_null_for_foreign_event() {
        let server = make_server(false);
        seed_event(&server, "p2", "theirs", "Theirs", "a0");
        seed_event(&server, "p1", "deleted", "Deleted", "a1");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM narrative_field_authority WHERE entity_kind = 'event' AND entity_id = 'deleted'",
                [],
            )
            .unwrap();
            conn.execute(
                "DELETE FROM events WHERE id = 'deleted' AND project_id = 'p1'",
                [],
            )
            .unwrap();
        }
        for event_id in ["theirs", "deleted", "missing"] {
            let res = get_event_detail(
                &server,
                GetEventDetailParams {
                    event_id: event_id.to_string(),
                    scene_id: None,
                },
            )
            .await
            .unwrap();
            assert!(
                result_json(&res).is_null(),
                "{event_id} must read as not found"
            );
        }
    }

    #[tokio::test]
    async fn get_character_timeline_is_project_scoped() {
        let server = make_server(false);
        seed_codex(&server, "p1", "hero");
        // p2 event with hero as primary must not leak into p1's timeline.
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind, primary_codex_id,
                                     created_at, updated_at)
                 VALUES ('e2', 'p2', 'Foreign', 'a0', 'generic', 'hero',
                         datetime('now'), datetime('now'))",
                [],
            )
            .unwrap();
        }
        let res = get_character_timeline(
            &server,
            GetCharacterTimelineParams {
                codex_id: "hero".to_string(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        let json = result_json(&res);
        assert_eq!(json["events"].as_array().unwrap().len(), 0);
    }

    // ── tracked write round-trip ─────────────────────────────────────────────

    #[tokio::test]
    async fn create_event_appends_after_legacy_scan_ordinals() {
        for tail in ["a000000000000", "a000000000010"] {
            let server = make_server(false);
            seed_event(&server, "p1", "legacy", "Old event", tail);
            seed_event(&server, "p2", "foreign", "Other project", "b00");
            let params = || {
                serde_json::from_value::<CreateEventParams>(serde_json::json!({
                    "request_id": "append-event",
                    "title": "Appended",
                    "start_time": 10,
                    "precision": "exact"
                }))
                .unwrap()
            };
            let created = result_json(&create_event(&server, params()).await.unwrap());
            assert_eq!(
                result_json(&create_event(&server, params()).await.unwrap()),
                created
            );
            let conn = server.conn.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT id, ordinal FROM events WHERE project_id = 'p1' ORDER BY ordinal")
                .unwrap();
            let events = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            assert_eq!(
                events,
                [
                    ("legacy".to_string(), tail.to_string()),
                    (
                        created["id"].as_str().unwrap().to_string(),
                        "a1".to_string()
                    ),
                ]
            );
        }
    }

    #[tokio::test]
    async fn create_event_is_tracked_with_mcp_surface() {
        let server = make_server(false);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "First clash".to_string(),
                note: Some("a note".to_string()),
                kind: Some("generic".to_string()),
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(10),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .unwrap();
        let id = result_json(&res)["id"].as_str().unwrap().to_string();

        let conn = server.conn.lock().unwrap();
        let title: String = conn
            .query_row(
                "SELECT title FROM events WHERE id = ?1 AND project_id = 'p1'",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "First clash");
        let (domain, op_type, session): (String, String, String) = conn
            .query_row(
                "SELECT domain, op_type, session_id FROM change_events",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(domain, "event");
        assert_eq!(op_type, "event.create");
        assert_eq!(session, "sess-mcp");
        let (surface, op_kind): (String, String) = conn
            .query_row("SELECT surface, op_kind FROM undo_journal", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(surface, "mcp");
        assert_eq!(op_kind, "create");
    }

    #[tokio::test]
    async fn create_event_round_trips_calendar_fields() {
        let server = make_server(false);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Dawn raid".to_string(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(3),
                end_time: Some(4),
                start_minute: Some(540),
                end_minute: Some(600),
                start_granularity: Some("time".to_string()),
                end_granularity: Some("day".to_string()),
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .unwrap();
        let id = result_json(&res)["id"].as_str().unwrap().to_string();

        // detail round-trip (camelCase keys)
        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: id.clone(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        let json = result_json(&detail);
        assert_eq!(json["version"], 1, "detail must expose the Event OCC token");
        assert_eq!(json["startMinute"], 540);
        assert!(json["endMinute"].is_null());
        assert_eq!(json["startGranularity"], "time");
        assert_eq!(json["endGranularity"], "day");

        // collect_event_snapshot round-trip via undo_journal.after_json
        let conn = server.conn.lock().unwrap();
        let after: String = conn
            .query_row(
                "SELECT after_json FROM undo_journal WHERE op_kind = 'create'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(snap["eventData"]["startMinute"], 540);
        assert!(snap["eventData"]["endMinute"].is_null());
        assert_eq!(snap["eventData"]["startGranularity"], "time");
        assert_eq!(snap["eventData"]["endGranularity"], "day");
    }

    #[tokio::test]
    async fn create_event_infers_omitted_granularity_from_date_components() {
        let server = make_server(false);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Inferred".to_string(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(3),
                end_time: Some(4),
                start_minute: None,
                end_minute: Some(600),
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .expect("inferred create");
        let id = result_json(&res)["id"].as_str().unwrap().to_string();
        let detail = get_event_detail(&server, GetEventDetailParams { event_id: id, scene_id: None })
            .await
            .expect("event detail");
        let json = result_json(&detail);
        assert_eq!(json["startGranularity"], "day");
        assert!(json["startMinute"].is_null());
        assert_eq!(json["endGranularity"], "time");
        assert_eq!(json["endMinute"], 600);
    }

    #[tokio::test]
    async fn create_event_defaults_start_granularity_to_day() {
        let server = make_server(false);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Vague".to_string(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await
        .unwrap();
        let id = result_json(&res)["id"].as_str().unwrap().to_string();
        let detail = get_event_detail(&server, GetEventDetailParams { event_id: id, scene_id: None })
            .await
            .unwrap();
        let json = result_json(&detail);
        // 開始の日だけを渡し、粒度を省略したので「日」。
        assert_eq!(json["startGranularity"], "day");
        assert_eq!(json["endGranularity"], "none");
        assert!(json["startMinute"].is_null());
        assert!(json["endMinute"].is_null());
    }

    #[tokio::test]
    async fn update_event_changes_calendar_fields() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET detail = 'rich-detail', lane_group = 'lane-a'
                 WHERE id = 'e1'",
                [],
            )
            .unwrap();
        }
        update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                title: None,
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: None,
                start_time: Some(Some(5)),
                end_time: None,
                start_minute: Some(Some(720)),
                end_minute: None,
                start_granularity: Some(Some("month".to_string())),
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
            },
        )
        .await
        .unwrap();
        let detail = get_event_detail(
            &server,
            GetEventDetailParams {
                event_id: "e1".to_string(),
                scene_id: None,
            },
        )
        .await
        .unwrap();
        let json = result_json(&detail);
        assert_eq!(json["startTime"], 5);
        assert!(json["startMinute"].is_null());
        assert_eq!(json["startGranularity"], "month");
        // untouched end_* keep the seeded defaults
        assert_eq!(json["endGranularity"], "none");
        assert!(json["endMinute"].is_null());

        let conn = server.conn.lock().unwrap();
        let (before, after): (String, String) = conn
            .query_row(
                "SELECT before_json, after_json FROM undo_journal
                 WHERE entity_id = 'e1' AND op_kind = 'update'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        for snapshot in [before, after] {
            let snapshot: serde_json::Value = serde_json::from_str(&snapshot).unwrap();
            assert_eq!(snapshot["eventData"]["detail"], "rich-detail");
            assert_eq!(snapshot["eventData"]["laneGroup"], "lane-a");
        }
    }

    #[tokio::test]
    async fn update_event_pinned_clears_ai_owned_primary_and_location() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "Event", "a0");
        seed_codex(&server, "p1", "hero");
        seed_codex(&server, "p1", "place");
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE events SET primary_codex_id = 'hero', location_codex_id = 'place',
                     start_time = 5, start_granularity = 'day' WHERE id = 'e1';",
            )
            .unwrap();

        update_event(
            &server,
            serde_json::from_value(serde_json::json!({
                "request_id": "clear-refs", "event_id": "e1", "base_version": 0,
                "primary_codex_id": "", "location_codex_id": "",
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT primary_codex_id IS NULL AND location_codex_id IS NULL
                 FROM events WHERE id = ?1",
                "e1"
            ),
            1
        );
    }

    #[tokio::test]
    async fn update_event_pinned_can_clear_author_primary() {
        use serde_json::json;

        let server = make_server(false);
        seed_event(&server, "p1", "author", "Event", "a0");
        seed_codex(&server, "p1", "hero");
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE events SET primary_codex_id = 'hero', start_time = 5,
                     start_granularity = 'day' WHERE id = 'author';
                 UPDATE narrative_field_authority SET owner_kind = 'human'
                   WHERE entity_id = 'author' AND field_path = '/primaryCodexId';",
            )
            .unwrap();

        update_event(
            &server,
            serde_json::from_value(json!({
                "request_id": "clear-primary", "event_id": "author", "base_version": 0,
                "primary_codex_id": "",
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT primary_codex_id IS NULL FROM events WHERE id = ?1",
                "author"
            ),
            1
        );
    }

    #[tokio::test]
    async fn update_event_pinned_preserves_author_ownership_and_audits_only_overrides() {
        use grimodex_db::agent_event_write_probe::{
            agent_event_write_probe, AgentEventWriteProbeResult,
        };
        use serde_json::{json, Value};

        let server = GrimodexServer::new(
            rusqlite::Connection::open_in_memory().unwrap(),
            "p1".into(),
            false,
            false,
            "session".into(),
            grimodex_core::policy::parse_policy_json(FULL_POLICY).toggles,
        );
        server.conn.migrate().unwrap();
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO projects (id, ai_policy) VALUES ('p1', ?1)",
                [FULL_POLICY],
            )
            .unwrap();
        seed_scene(&server, "p1", "reveal");
        seed_event(&server, "p1", "author", "Before", "a0");
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE events SET start_time = 5, start_granularity = 'day', secret = 1
              WHERE id = 'author';
             DELETE FROM narrative_field_authority WHERE entity_id = 'author'
               AND field_path IN ('/title', '/revealSceneId');",
            )
            .unwrap();

        for (input, path, version) in [
            (
                json!({
                    "request_id": "set-reveal", "event_id": "author", "base_version": 0,
                    "reveal_scene_id": "reveal",
                }),
                "/revealSceneId",
                1,
            ),
            (
                json!({
                    "request_id": "author-update", "event_id": "author", "base_version": 1,
                    "title": "After", "note": "AI note", "secret": false,
                }),
                "/title",
                2,
            ),
        ] {
            let updated = update_event(&server, serde_json::from_value(input).unwrap())
                .await
                .unwrap();
            let result = result_json(&updated);
            assert_eq!(result["version"], version);
            let audit: String = server
                .conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT payload FROM change_events WHERE event_uid = ?1",
                    [result["changeEventUid"].as_str().unwrap()],
                    |row| row.get(0),
                )
                .unwrap();
            let audit: Value = serde_json::from_str(&audit).unwrap();
            assert_eq!(audit["humanFieldOverride"], "mcp-no-approval");
            assert_eq!(audit["paths"], json!([path]));
        }
        {
            let conn = server.conn.lock().unwrap();
            let state: (String, String, i64) = conn
                .query_row(
                    "SELECT title, reveal_scene_id, secret FROM events WHERE id = 'author'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(state, ("After".to_owned(), "reveal".to_owned(), 1));
            for (path, expected) in [
                ("/title", "human"),
                ("/revealSceneId", "human"),
                ("/note", "ai"),
            ] {
                let owner: String = conn
                    .query_row(
                        "SELECT owner_kind FROM narrative_field_authority
                      WHERE project_id = 'p1' AND entity_kind = 'event'
                        AND entity_id = 'author' AND field_path = ?1",
                        [path],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(owner, expected, "{path}");
            }
        }

        assert!(matches!(
            agent_event_write_probe(
                &server.conn,
                json!({
                    "projectId": "p1", "eventId": "author", "tool": "update_event",
                    "payload": {"title": "In-app edit"},
                })
            ),
            AgentEventWriteProbeResult::NeedsApproval { .. }
        ));
        update_event(
            &server,
            serde_json::from_value(json!({
                "request_id": "clear-reveal", "event_id": "author", "base_version": 2,
                "reveal_scene_id": "",
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT reveal_scene_id IS NULL FROM events WHERE id = ?1",
                "author"
            ),
            1
        );
        let before = event_write_counts(&server);
        let error = delete_event(
            &server,
            EventIdParams {
                request_id: "delete-author".into(),
                event_id: "author".into(),
                base_version: 3,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.message, "internal error");
        assert_eq!(event_write_counts(&server), before);
    }

    #[tokio::test]
    async fn update_event_all_projects_never_gets_override_even_after_select() {
        use serde_json::json;

        let server = make_server_with_scope(false, true);
        seed_event(&server, "p1", "author-1", "One", "a0");
        seed_event(&server, "p2", "author-2", "Two", "a0");
        server.conn.lock().unwrap().execute_batch(
            "UPDATE projects SET ai_policy = (SELECT ai_policy FROM projects WHERE id = 'p1')
              WHERE id = 'p2';
             UPDATE events SET start_time = 5, start_granularity = 'day';
             UPDATE narrative_field_authority SET owner_kind = 'human' WHERE field_path = '/title';",
        ).unwrap();
        let before = event_write_counts(&server);

        for (project, event) in [("p1", "author-1"), ("p2", "author-2")] {
            if project == "p2" {
                crate::tools::project::select_project(
                    &server,
                    crate::tools::project::SelectProjectParams {
                        project_id: project.into(),
                    },
                )
                .await
                .unwrap();
            }
            assert_eq!(server.project_id(), project);
            assert!(server.event_write_exemption().is_none());
            let error = update_event(
                &server,
                serde_json::from_value(json!({
                    "request_id": format!("update-{event}"), "event_id": event,
                    "base_version": 0, "title": "Denied",
                }))
                .unwrap(),
            )
            .await
            .unwrap_err();
            assert_eq!(error.message, "internal error");
            let error = delete_event(
                &server,
                EventIdParams {
                    request_id: format!("delete-{event}"),
                    event_id: event.into(),
                    base_version: 0,
                },
            )
            .await
            .unwrap_err();
            assert_eq!(error.message, "internal error");
            assert_eq!(
                scalar(&server, "SELECT version FROM events WHERE id = ?1", event),
                0
            );
        }
        assert_eq!(event_write_counts(&server), before);
    }

    #[tokio::test]
    async fn update_event_all_projects_cannot_set_the_reveal_scene_of_an_author_event() {
        use serde_json::json;

        let server = make_server_with_scope(false, true);
        seed_scene(&server, "p1", "reveal-scene");
        seed_event(&server, "p1", "author-reveal", "Author", "a0");
        seed_event(&server, "p1", "ai-reveal", "Generated", "a1");
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE events SET start_time = 5, start_granularity = 'day';
             DELETE FROM narrative_field_authority WHERE field_path = '/revealSceneId';
             UPDATE narrative_field_authority SET owner_kind = 'ai';
             UPDATE narrative_field_authority SET owner_kind = 'human'
              WHERE entity_id = 'author-reveal' AND field_path = '/title';",
            )
            .unwrap();
        let before = event_write_counts(&server);
        let input = |event: &str, request: &str| {
            serde_json::from_value(json!({
                "request_id": request, "event_id": event, "base_version": 0,
                "reveal_scene_id": "reveal-scene",
            }))
            .unwrap()
        };

        let error = update_event(&server, input("author-reveal", "reveal-author"))
            .await
            .unwrap_err();
        assert_eq!(error.message, "internal error");
        assert_eq!(
            scalar(
                &server,
                "SELECT version = 0 AND reveal_scene_id IS NULL FROM events WHERE id = ?1",
                "author-reveal"
            ),
            1
        );
        assert_eq!(event_write_counts(&server), before);

        // An event whose fields are all AI-owned is not an author event.
        update_event(&server, input("ai-reveal", "reveal-ai"))
            .await
            .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT reveal_scene_id = 'reveal-scene' FROM events WHERE id = ?1",
                "ai-reveal"
            ),
            1
        );
    }

    #[tokio::test]
    async fn update_event_pinned_override_is_project_bound_and_respects_locks() {
        use grimodex_db::agent_writes::agent_event_update_with_request_impl;
        use serde_json::json;

        assert!(make_server(true).event_write_exemption().is_none());
        let server = make_server(false);
        seed_event(&server, "p1", "locked", "Locked", "a0");
        seed_event(&server, "p2", "foreign", "Foreign", "a0");
        server
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE events SET start_time = 5, start_granularity = 'day';
             UPDATE narrative_field_authority SET owner_kind = 'human',
                explicit_lock = (entity_id = 'locked') WHERE field_path = '/title';",
            )
            .unwrap();
        let before = event_write_counts(&server);
        let params = |event| {
            serde_json::from_value(json!({
                "request_id": "denied", "event_id": event, "base_version": 0, "title": "Denied",
            }))
            .unwrap()
        };
        assert_eq!(
            update_event(&server, params("locked"))
                .await
                .unwrap_err()
                .message,
            "internal error"
        );
        for event in ["foreign", "missing"] {
            assert_eq!(
                update_event(&server, params(event))
                    .await
                    .unwrap_err()
                    .message,
                "event not found"
            );
        }
        let error = agent_event_update_with_request_impl(
            &server.conn,
            serde_json::from_value(json!({
                "projectId": "p2", "sessionId": "session", "surface": "mcp",
                "eventId": "foreign", "baseVersion": 0, "title": "Denied",
            }))
            .unwrap(),
            Some("mismatched-override"),
            server.event_write_exemption(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("exemption binding mismatch"));
        let error = agent_event_update_with_request_impl(
            &server.conn,
            serde_json::from_value(json!({
                "projectId": "p1", "sessionId": "session", "surface": "mcp",
                "eventId": "foreign", "baseVersion": 0, "title": "Denied",
            }))
            .unwrap(),
            Some("foreign-event"),
            server.event_write_exemption(),
        )
        .unwrap_err();
        assert!(error.to_string().contains("not found in project"));
        assert_eq!(event_write_counts(&server), before);
    }

    #[tokio::test]
    async fn update_event_rejects_empty_patch() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");

        let error = update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                title: None,
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: None,
                start_time: None,
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
            },
        )
        .await
        .expect_err("empty MCP event updates must be rejected");

        assert_eq!(error.message, "internal error");
        assert_eq!(
            scalar(&server, "SELECT version FROM events WHERE id = ?1", "e1"),
            0
        );
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = ?1",
                "e1"
            ),
            0
        );
    }

    #[tokio::test]
    async fn update_event_rejects_stale_base_version_non_destructively() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "Seed", "a0");
        let params = |title: &str, base_version| UpdateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: "e1".to_string(),
            base_version,
            title: Some(Some(title.to_string())),
            note: None,
            kind: None,
            primary_codex_id: None,
            location_codex_id: None,
            precision: None,
                start_time: None,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: None,
        };

        let fresh = update_event(&server, params("Fresh", 0))
            .await
            .expect("fresh update");
        assert_eq!(
            result_json(&fresh)["version"],
            1,
            "update must return the incremented token"
        );
        assert!(update_event(&server, params("Stale", 0)).await.is_err());

        let conn = server.conn.lock().unwrap();
        let (title, version): (String, i64) = conn
            .query_row(
                "SELECT title, version FROM events WHERE id = 'e1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "Fresh");
        assert_eq!(version, 1);
        let journal_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM undo_journal WHERE entity_id = 'e1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(journal_count, 1);
    }

    #[tokio::test]
    async fn delete_event_authority_refusals_return_the_same_internal_error() {
        async fn refusal(all_projects: bool, setup: &str, reason: &str) -> ErrorData {
            let server = make_server_with_scope(false, all_projects);
            seed_scene(&server, "p1", "scene");
            seed_event(&server, "p1", "e1", "Event", "a0");
            assert_eq!(server.conn.lock().unwrap().execute(setup, []).unwrap(), 1);
            let params = EventIdParams {
                request_id: "delete".into(),
                event_id: "e1".into(),
                base_version: 0,
            };
            let cause = grimodex_db::agent_writes::agent_event_delete_with_request_impl(
                &server.conn,
                grimodex_db::agent_writes::AgentEventIdPayload {
                    project_id: server.project_id(),
                    session_id: server.session_id.clone(),
                    surface: Some("mcp".into()),
                    event_id: params.event_id.clone(),
                    base_version: params.base_version,
                    expected: None,
                },
                Some(&params.request_id),
            )
            .unwrap_err();
            assert!(cause.to_string().starts_with(reason), "{cause}");
            let error = delete_event(&server, params).await.unwrap_err();
            assert_eq!(
                scalar(&server, "SELECT version FROM events WHERE id = ?1", "e1"),
                0
            );
            error
        }

        for all_projects in [false, true] {
            let scene = refusal(
                all_projects,
                "UPDATE events SET author_reveal_scene_id = 'scene' WHERE id = 'e1'",
                "EVENT_AUTHOR_REVEAL_DELETE_DENIED:",
            )
            .await;
            let human = refusal(
                all_projects,
                "UPDATE narrative_field_authority SET owner_kind = 'human'
                 WHERE entity_id = 'e1' AND field_path = '/title'",
                "NEX_FIELD_AUTHORITY_DENIED:",
            )
            .await;
            assert_eq!(scene, human);
            assert_eq!(scene, ErrorData::internal_error("internal error", None));
        }
    }

    #[tokio::test]
    async fn delete_event_rejects_stale_base_version_non_destructively() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "Seed", "a0");
        update_event(
            &server,
            UpdateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                title: Some(Some("Fresh".to_string())),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: None,
                start_time: None,
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
            },
        )
        .await
        .expect("fresh update");

        assert!(delete_event(
            &server,
            EventIdParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
            },
        )
        .await
        .is_err());

        let conn = server.conn.lock().unwrap();
        let (title, version): (String, i64) = conn
            .query_row(
                "SELECT title, version FROM events WHERE id = 'e1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "Fresh");
        assert_eq!(version, 1);
        let delete_journals: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM undo_journal WHERE op_kind = 'delete'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(delete_journals, 0);
    }

    #[tokio::test]
    async fn delete_event_cascades_and_snapshots_associations() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        seed_codex(&server, "p1", "alice");
        seed_event(&server, "p1", "cause", "Cause", "a0");
        // Effect event the relation points at; create the host via tool so it
        // carries participants + scene link, then relate + delete it.
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "Host".to_string(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: Some(vec!["alice".to_string()]),
                scene_ids: Some(vec!["s1".to_string()]),
            },
        )
        .await
        .unwrap();
        let host = result_json(&res)["id"].as_str().unwrap().to_string();
        add_event_relation(
            &server,
            EventRelationParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                cause_event_id: "cause".to_string(),
                effect_event_id: host.clone(),
            },
        )
        .await
        .unwrap();

        delete_event(
            &server,
            EventIdParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: host.clone(),
                base_version: 1,
            },
        )
        .await
        .unwrap();

        // Host gone; its participants/scene link/relations cascaded.
        assert_eq!(
            scalar(&server, "SELECT COUNT(*) FROM events WHERE id = ?1", &host),
            0
        );
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM event_participants WHERE event_id = ?1",
                &host
            ),
            0
        );
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1",
                &host
            ),
            0
        );
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM event_relations WHERE effect_event_id = ?1",
                &host
            ),
            0
        );
        // Delete journal carries a restorable cascade snapshot.
        let conn = server.conn.lock().unwrap();
        let before: String = conn
            .query_row(
                "SELECT before_json FROM undo_journal WHERE op_kind = 'delete'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&before).unwrap();
        assert_eq!(snap["participants"][0]["codexEntryId"], "alice");
        assert_eq!(snap["sceneLinks"][0]["sceneId"], "s1");
        assert!(!snap["sceneLinks"][0]["incarnationToken"]
            .as_str()
            .unwrap_or_default()
            .is_empty());
        assert_eq!(snap["relations"]["asEffect"][0]["causeEventId"], "cause");
    }

    #[tokio::test]
    async fn set_participants_replaces_and_tracks() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        for id in ["a", "b", "c"] {
            seed_codex(&server, "p1", id);
        }
        let first = set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["a".to_string(), "b".to_string()],
            },
        )
        .await
        .unwrap();
        assert_eq!(result_json(&first)["version"], 1);
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM event_participants WHERE event_id = ?1",
                "e1"
            ),
            2
        );
        // Replace with a single participant.
        let second = set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 1,
                codex_entry_ids: vec!["c".to_string()],
            },
        )
        .await
        .unwrap();
        assert_eq!(result_json(&second)["version"], 2);
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM event_participants WHERE event_id = ?1",
                "e1"
            ),
            1
        );
    }

    #[tokio::test]
    async fn set_participants_preserves_base_hidden_existing_participant() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        for id in ["a", "b", "hidden"] {
            seed_codex(&server, "p1", id);
        }
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'hidden'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO event_participants (event_id, codex_entry_id, role)
                 VALUES ('e1', 'a', NULL), ('e1', 'hidden', 'ally')",
                [],
            )
            .unwrap();
        }

        let result = set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["b".to_string()],
            },
        )
        .await
        .expect("replace participants");
        assert!(!result_json(&result).to_string().contains("hidden"));

        let conn = server.conn.lock().unwrap();
        let mut statement = conn
            .prepare(
                "SELECT codex_entry_id, role FROM event_participants
                 WHERE event_id = 'e1' ORDER BY codex_entry_id",
            )
            .unwrap();
        let participants: Vec<(String, Option<String>)> = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            participants,
            vec![
                ("b".to_string(), None),
                ("hidden".to_string(), Some("ally".to_string()))
            ]
        );
    }

    #[tokio::test]
    async fn set_participants_rejects_stale_aggregate_version() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        seed_codex(&server, "p1", "fresh");
        seed_codex(&server, "p1", "stale");
        set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["fresh".to_string()],
            },
        )
        .await
        .expect("fresh participants");

        assert!(set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["stale".to_string()],
            },
        )
        .await
        .is_err());

        let conn = server.conn.lock().unwrap();
        let participants: Vec<String> = conn
            .prepare(
                "SELECT codex_entry_id FROM event_participants
                 WHERE event_id = 'e1' ORDER BY codex_entry_id",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(participants, vec!["fresh"]);
        let version: i64 = conn
            .query_row("SELECT version FROM events WHERE id = 'e1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 1);
    }

    #[tokio::test]
    async fn set_participants_rejects_foreign_codex_without_mutation() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        seed_codex(&server, "p2", "foreign");

        assert!(set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["foreign".to_string()],
            },
        )
        .await
        .is_err());

        let conn = server.conn.lock().unwrap();
        let (version, participants): (i64, i64) = conn
            .query_row(
                "SELECT e.version, COUNT(ep.codex_entry_id)
                 FROM events e
                 LEFT JOIN event_participants ep ON ep.event_id = e.id
                 WHERE e.id = 'e1'
                 GROUP BY e.id",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(version, 0);
        assert_eq!(participants, 0);
        let journals: i64 = conn
            .query_row("SELECT COUNT(*) FROM undo_journal", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journals, 0);
    }

    #[tokio::test]
    async fn create_event_rejects_foreign_participant_and_scene_atomically() {
        let server = make_server(false);
        seed_codex(&server, "p2", "foreign-codex");
        seed_scene(&server, "p2", "foreign-scene");

        let params = |participants: Vec<String>, scenes: Vec<String>| CreateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            title: "Host".to_string(),
            note: None,
            kind: None,
            primary_codex_id: None,
            location_codex_id: None,
            precision: Some("exact".into()),
                start_time: Some(0),
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: None,
            participant_codex_ids: Some(participants),
            scene_ids: Some(scenes),
        };

        assert!(create_event(
            &server,
            params(vec!["foreign-codex".to_string()], Vec::new()),
        )
        .await
        .is_err());
        assert!(create_event(
            &server,
            params(Vec::new(), vec!["foreign-scene".to_string()]),
        )
        .await
        .is_err());

        let conn = server.conn.lock().unwrap();
        let events: i64 = conn
            .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
            .unwrap();
        let journals: i64 = conn
            .query_row("SELECT COUNT(*) FROM undo_journal", [], |row| row.get(0))
            .unwrap();
        let changes: i64 = conn
            .query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!((events, journals, changes), (0, 0, 0));
    }

    #[tokio::test]
    async fn create_event_rejects_foreign_scalar_references_atomically() {
        let server = make_server(false);
        seed_codex(&server, "p2", "foreign-codex");
        seed_scene(&server, "p2", "foreign-scene");

        let params = |primary_codex_id: Option<&str>,
                      location_codex_id: Option<&str>,
                      reveal_scene_id: Option<&str>| CreateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            title: "Host".to_string(),
            note: None,
            kind: None,
            primary_codex_id: primary_codex_id.map(str::to_string),
            location_codex_id: location_codex_id.map(str::to_string),
            precision: Some("exact".into()),
                start_time: Some(0),
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: reveal_scene_id.map(str::to_string),
            participant_codex_ids: None,
            scene_ids: None,
        };

        assert!(
            create_event(&server, params(Some("foreign-codex"), None, None),)
                .await
                .is_err()
        );
        assert!(
            create_event(&server, params(None, Some("foreign-codex"), None),)
                .await
                .is_err()
        );
        assert!(
            create_event(&server, params(None, None, Some("foreign-scene")),)
                .await
                .is_err()
        );

        let conn = server.conn.lock().unwrap();
        let events: i64 = conn
            .query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))
            .unwrap();
        let journals: i64 = conn
            .query_row("SELECT COUNT(*) FROM undo_journal", [], |row| row.get(0))
            .unwrap();
        let changes: i64 = conn
            .query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!((events, journals, changes), (0, 0, 0));
    }

    #[tokio::test]
    async fn update_event_rejects_foreign_scalar_references_atomically() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "Original", "a0");
        seed_codex(&server, "p2", "foreign-codex");
        seed_scene(&server, "p2", "foreign-scene");

        let params = |primary_codex_id: Option<&str>,
                      location_codex_id: Option<&str>,
                      reveal_scene_id: Option<&str>| UpdateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: "e1".to_string(),
            base_version: 0,
            title: None,
            note: None,
            kind: None,
            primary_codex_id: primary_codex_id.map(|id| Some(id.to_string())),
            location_codex_id: location_codex_id.map(|id| Some(id.to_string())),
            precision: None,
                start_time: None,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: reveal_scene_id.map(|id| Some(id.to_string())),
        };

        assert!(
            update_event(&server, params(Some("foreign-codex"), None, None),)
                .await
                .is_err()
        );
        assert!(
            update_event(&server, params(None, Some("foreign-codex"), None),)
                .await
                .is_err()
        );
        assert!(
            update_event(&server, params(None, None, Some("foreign-scene")),)
                .await
                .is_err()
        );

        let conn = server.conn.lock().unwrap();
        let row: (String, i64, Option<String>, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT title, version, primary_codex_id, location_codex_id, reveal_scene_id
                 FROM events WHERE id = 'e1'",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row, ("Original".to_string(), 0, None, None, None));
        let journals: i64 = conn
            .query_row("SELECT COUNT(*) FROM undo_journal", [], |row| row.get(0))
            .unwrap();
        let changes: i64 = conn
            .query_row("SELECT COUNT(*) FROM change_events", [], |row| row.get(0))
            .unwrap();
        assert_eq!((journals, changes), (0, 0));
    }

    #[tokio::test]
    async fn update_event_does_not_expose_hidden_primary_reference_guard() {
        let server = make_server(false);
        seed_event(&server, "p1", "e0", "Baseline", "a0");
        seed_event(&server, "p1", "e1", "Original", "a1");
        seed_codex(&server, "p1", "visible-codex");
        seed_codex(&server, "p1", "hidden-codex");
        seed_codex(&server, "p1", "replacement-codex");
        let update_primary = |request_id: &str, event_id: &str| UpdateEventParams {
            request_id: request_id.to_string(),
            event_id: event_id.to_string(),
            base_version: 0,
            title: None,
            note: None,
            kind: None,
            primary_codex_id: Some(Some("replacement-codex".to_string())),
            location_codex_id: None,
            precision: None,
                start_time: None,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: None,
        };
        // 基準：現在の主な人物が hidden でない出来事は、同じ要求（別の人物への変更）が通る。
        // これが無いと、下の拒否が「保護が効いた」のか「別の理由で失敗した」のか分からない。
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'visible-codex' WHERE id = 'e0'",
                [],
            )
            .unwrap();
        }
        update_event(&server, update_primary("visible-primary-update", "e0"))
            .await
            .expect("a visible primary reference can be changed by the MCP");
        {
            let conn = server.conn.lock().unwrap();
            let primary: Option<String> = conn
                .query_row(
                    "SELECT primary_codex_id FROM events WHERE id = 'e0'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(primary.as_deref(), Some("replacement-codex"));
        }
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden' WHERE id = 'hidden-codex'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hidden-codex' WHERE id = 'e1'",
                [],
            )
            .unwrap();
        }

        let error = update_event(&server, update_primary("hidden-primary-update", "e1"))
            .await
            .expect_err("MCP must reject changing the current primary reference");

        assert_eq!(error.message, "internal error");
        let message = error.message.to_lowercase();
        assert!(!message.contains("hidden"));
        assert!(!message.contains("secret"));
        assert_eq!(
            scalar(&server, "SELECT version FROM events WHERE id = ?1", "e1"),
            0
        );
        let conn = server.conn.lock().unwrap();
        let (primary, journals, changes): (Option<String>, i64, i64) = conn
            .query_row(
                "SELECT primary_codex_id,
                        (SELECT COUNT(*) FROM undo_journal WHERE entity_id = 'e1'),
                        (SELECT COUNT(*) FROM change_events WHERE entity_id = 'e1')
                 FROM events WHERE id = 'e1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(primary.as_deref(), Some("hidden-codex"));
        assert_eq!((journals, changes), (0, 0));
    }

    #[tokio::test]
    async fn stamp_and_unstamp_scene_event() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        seed_event(&server, "p1", "e1", "E1", "a0");
        stamp_scene_event(
            &server,
            SceneEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                scene_id: "s1".to_string(),
                event_id: "e1".to_string(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1",
                "e1"
            ),
            1
        );
        unstamp_scene_event(
            &server,
            SceneEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                scene_id: "s1".to_string(),
                event_id: "e1".to_string(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1",
                "e1"
            ),
            0
        );
    }

    // ── validation + gating ──────────────────────────────────────────────────

    #[tokio::test]
    async fn add_relation_rejects_self_loop() {
        let server = make_server(false);
        seed_event(&server, "p1", "e1", "E1", "a0");
        let res = add_event_relation(
            &server,
            EventRelationParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                cause_event_id: "e1".to_string(),
                effect_event_id: "e1".to_string(),
            },
        )
        .await;
        assert!(res.is_err(), "self-loop must be rejected");
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM event_relations WHERE cause_event_id = ?1",
                "e1"
            ),
            0
        );
    }

    #[tokio::test]
    async fn stamp_rejects_foreign_scene() {
        let server = make_server(false);
        seed_scene(&server, "p2", "s2"); // belongs to the other project
        seed_event(&server, "p1", "e1", "E1", "a0");
        let res = stamp_scene_event(
            &server,
            SceneEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                scene_id: "s2".to_string(),
                event_id: "e1".to_string(),
            },
        )
        .await;
        assert!(res.is_err(), "cross-project scene must be rejected");
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM scene_events WHERE event_id = ?1",
                "e1"
            ),
            0
        );
    }

    #[tokio::test]
    async fn all_event_write_tools_reject_foreign_deleted_and_missing_ids() {
        let server = make_server(false);
        seed_event(&server, "p2", "theirs", "Theirs", "a0");
        seed_event(&server, "p1", "deleted", "Deleted", "a1");
        seed_event(&server, "p1", "valid", "Valid", "a2");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM narrative_field_authority WHERE entity_kind = 'event' AND entity_id = 'deleted'",
                [],
            )
            .unwrap();
            conn.execute(
                "DELETE FROM events WHERE id = 'deleted' AND project_id = 'p1'",
                [],
            )
            .unwrap();
        }
        for event_id in ["theirs", "deleted", "missing"] {
            assert_event_write_tools_reject_id(&server, event_id).await;
        }
        let conn = server.conn.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM change_events", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "no tracked write for a foreign id");
        let title: String = conn
            .query_row("SELECT title FROM events WHERE id = 'theirs'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(title, "Theirs", "foreign row untouched");
    }

    #[tokio::test]
    async fn readonly_blocks_create_event() {
        let server = make_server(true);
        let res = create_event(
            &server,
            CreateEventParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                title: "blocked".to_string(),
                note: None,
                kind: None,
                primary_codex_id: None,
                location_codex_id: None,
                precision: Some("exact".into()),
                start_time: Some(0),
                end_time: None,
                start_minute: None,
                end_minute: None,
                start_granularity: None,
                end_granularity: None,
                secret: None,
                reveal_scene_id: None,
                participant_codex_ids: None,
                scene_ids: None,
            },
        )
        .await;
        assert!(res.is_err(), "readonly mode must reject writes");
        assert_eq!(
            scalar(
                &server,
                "SELECT COUNT(*) FROM events WHERE project_id = ?1",
                "p1"
            ),
            0
        );
    }

    // ── get_chronicle_state integration (DB path → Rust derive) ──────────────

    #[tokio::test]
    async fn chronicle_state_derives_for_stamped_scene() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO codex_entries (id, project_id, name, type) VALUES ('hero','p1','Hero','character')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind, primary_codex_id,
                                     start_time, start_granularity, created_at, updated_at)
                 VALUES ('e1','p1','Battle','a0','generic','hero', 5, 'day', datetime('now'), datetime('now'))",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES ('s1','e1')",
                [],
            )
            .unwrap();
        }
        let res = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".to_string()),
            },
        )
        .await
        .unwrap();
        let json = result_json(&res);
        assert_eq!(json["time"]["source"], "stamped");
        assert_eq!(json["time"]["startTime"], 5);
        // hero is the primary of the anchored event → present in characters.
        let chars = json["characters"].as_array().unwrap();
        assert!(chars
            .iter()
            .any(|c| c["codexId"] == "hero" && c["name"] == "Hero"));
        assert!(json.get("calendar").is_none());
    }

    #[tokio::test]
    async fn chronicle_state_includes_the_configured_calendar_summary() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind,
                                     start_time, start_granularity, created_at, updated_at)
                 VALUES ('e1','p1','Battle','a0','generic',5,'day',datetime('now'),datetime('now'))",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO project_calendar
                 (project_id, days_per_year, season_boundaries, start_year, months,
                  weekday_names, weekday_start_index, leap_rule, age_reckoning, reform)
                 VALUES ('p1', 360, '[{\"name\":\"Spring\",\"startDayOfYear\":0}]',
                         42, '[{\"name\":\"Moon\",\"days\":30}]', '[\"A\"]',
                         0, '{\"kind\":\"none\"}', 'counting', '{\"kind\":\"gregorian\"}')",
                [],
            )
            .unwrap();
        }
        let result = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".to_string()),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            result_json(&result)["calendar"],
            serde_json::json!({
                "daysPerYear": 360,
                "startYear": 42,
                "months": "[{\"name\":\"Moon\",\"days\":30}]",
                "leapRule": "{\"kind\":\"none\"}",
                "reform": "{\"kind\":\"gregorian\"}"
            })
        );
    }

    #[tokio::test]
    async fn chronicle_state_marks_disclosure_and_omits_archived_reveal_scene() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
                 VALUES ('s2','p1','scene','Later chapter','a1')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, archived_at)
                 VALUES ('sArchived','p1','scene','Archived chapter','a2',datetime('now'))",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind, reveal_scene_id,
                                     start_time, start_granularity, created_at, updated_at)
                 VALUES ('e1','p1','Secret plan','a0','generic','s2',2,'day',datetime('now'),datetime('now')),
                        ('e2','p1','Archived disclosure','a0','generic','sArchived',1,'day',datetime('now'),datetime('now'))",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES ('s1','e1')",
                [],
            )
            .unwrap();
        }
        let res = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".to_string()),
            },
        )
        .await
        .unwrap();
        let events = result_json(&res)["recentEvents"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(
            events[0]["revealScene"],
            serde_json::json!({
                "id": "s2",
                "title": "Later chapter",
                "revealedToReader": false
            })
        );
        assert!(events[1].get("revealScene").is_none());
    }

    #[tokio::test]
    async fn chronicle_tools_keep_base_hidden_codex_hidden_and_expose_hidden_phase_entries() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        for id in [
            "hidden-base",
            "hidden-phase",
            "hidden-place",
            "hero",
            "old-place",
            "unrelated",
        ] {
            seed_codex(&server, "p1", id);
        }
        seed_codex(&server, "p2", "foreign-codex");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE codex_entries SET name = CASE id
                    WHEN 'hidden-base' THEN 'Secret Base Person'
                    WHEN 'hidden-phase' THEN 'Secret Phase Person'
                    WHEN 'hidden-place' THEN 'Secret Place'
                    WHEN 'hero' THEN 'Hero'
                    WHEN 'old-place' THEN 'Old Place'
                    WHEN 'unrelated' THEN 'Unrelated'
                    WHEN 'foreign-codex' THEN 'Foreign Person'
                 END
                 WHERE id IN ('hidden-base', 'hidden-phase', 'hidden-place', 'hero',
                              'old-place', 'unrelated', 'foreign-codex')",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE codex_entries SET context_mode = 'hidden'
                 WHERE id IN ('hidden-base', 'hidden-place', 'foreign-codex')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                 VALUES ('hidden-phase-row', 'hidden-phase', '', 'hidden')",
                [],
            )
            .unwrap();
        }

        seed_event(&server, "p1", "event-list", "Event", "a0");
        seed_event(&server, "p1", "event-detail", "Event", "a1");
        seed_event(&server, "p1", "event-hidden-death", "Event", "a2");
        seed_event(&server, "p1", "event-old-location", "Event", "a3");
        seed_event(&server, "p1", "event-hidden-location", "Event", "a4");
        seed_event(&server, "p1", "event-anchor", "Event", "a5");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hidden-base'
                 WHERE id IN ('event-list', 'event-detail')",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET location_codex_id = 'hidden-place'
                 WHERE id = 'event-detail'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hidden-phase', kind = 'death', start_time = 2
                 WHERE id = 'event-hidden-death'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero', location_codex_id = 'old-place', start_time = 1, start_granularity = 'day'
                 WHERE id = 'event-old-location'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero', location_codex_id = 'hidden-place', start_time = 2, start_granularity = 'day'
                 WHERE id = 'event-hidden-location'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE events SET primary_codex_id = 'hero', start_time = 3, start_granularity = 'day' WHERE id = 'event-anchor'",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO event_participants (event_id, codex_entry_id, role)
                 VALUES ('event-detail', 'hidden-phase', 'supporting')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES ('s1', 'event-anchor')",
                [],
            )
            .unwrap();
        }

        let list = result_json(
            &list_events(&server, ListEventsParams { kind: None, scene_id: None })
                .await
                .unwrap(),
        );
        assert_eq!(
            list["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|event| event["id"] == "event-list")
                .unwrap()["primaryCharacter"],
            serde_json::Value::Null
        );

        let detail = result_json(
            &get_event_detail(
                &server,
                GetEventDetailParams {
                    event_id: "event-detail".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(detail["primaryCharacter"], serde_json::Value::Null);
        assert_eq!(detail["location"], serde_json::Value::Null);
        assert_eq!(
            detail["participants"],
            serde_json::json!([{
                "codexId": "hidden-phase",
                "name": "Secret Phase Person",
                "role": "supporting"
            }])
        );

        let hidden_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "hidden-base".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        let hidden_phase_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "hidden-phase".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        let missing_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "missing-codex".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        let foreign_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "foreign-codex".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert!(hidden_timeline.is_null());
        assert_eq!(hidden_timeline, missing_timeline);
        assert_eq!(hidden_phase_timeline["character"], "Secret Phase Person");
        assert!(hidden_phase_timeline["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["id"] == "event-hidden-death"));
        assert_eq!(foreign_timeline, missing_timeline);
        let empty_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(empty_timeline, missing_timeline);
        let missing_detail = result_json(
            &get_event_detail(
                &server,
                GetEventDetailParams {
                    event_id: "missing-event".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(hidden_timeline, missing_detail);
        let unrelated_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "unrelated".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(unrelated_timeline["character"], "Unrelated");
        assert!(unrelated_timeline["events"].as_array().unwrap().is_empty());

        let state = result_json(
            &get_chronicle_state(
                &server,
                GetChronicleStateParams {
                    scene_id: Some("s1".into()),
                },
            )
            .await
            .unwrap(),
        );
        let characters = state["characters"].as_array().unwrap();
        assert_eq!(characters.len(), 1);
        assert_eq!(characters[0]["codexId"], "hero");
        assert_eq!(characters[0]["location"], serde_json::Value::Null);

        let listed_hidden_phase_event = list["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|event| event["id"] == "event-hidden-death")
            .unwrap();
        assert_eq!(
            listed_hidden_phase_event["primaryCharacter"],
            "Secret Phase Person"
        );

        for output in [&list, &detail, &hidden_timeline, &state] {
            let json = output.to_string();
            for hidden_id in ["hidden-base", "hidden-place"] {
                assert!(!json.contains(hidden_id), "{hidden_id} leaked in {json}");
            }
            for hidden_name in ["Secret Base Person", "Secret Place"] {
                assert!(
                    !json.contains(hidden_name),
                    "{hidden_name} leaked in {json}"
                );
            }
        }
    }

    #[tokio::test]
    async fn chronicle_tools_omit_codex_ids_and_names_with_unknown_context_modes() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        seed_event(&server, "p1", "event-base", "Event", "a0");
        seed_event(&server, "p1", "event-phase", "Event", "a1");
        seed_event(&server, "p1", "event-visible", "Event", "a2");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO codex_entries (id, project_id, name, context_mode)
                 VALUES ('unknown-base', 'p1', 'Unknown Base Person', 'future-mode'),
                        ('unknown-phase', 'p1', 'Unknown Phase Person', 'mentioned'),
                        ('hero', 'p1', 'Hero', 'always'),
                        ('companion', 'p1', 'Companion', 'mentioned'),
                        ('place', 'p1', 'Visible Place', 'suppress');
                 INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                 VALUES ('unknown-phase-row', 'unknown-phase', '', 'future-mode'),
                        ('place-phase-row', 'place', '', 'always');
                 UPDATE events SET primary_codex_id = 'unknown-base',
                     location_codex_id = 'unknown-phase', start_time = 1, start_granularity = 'day'
                 WHERE id = 'event-base';
                 UPDATE events SET primary_codex_id = 'unknown-phase',
                     location_codex_id = 'unknown-base', start_time = 2, start_granularity = 'day'
                 WHERE id = 'event-phase';
                 UPDATE events SET primary_codex_id = 'hero',
                     location_codex_id = 'place', start_time = 3, start_granularity = 'day'
                 WHERE id = 'event-visible';
                 INSERT INTO event_participants (event_id, codex_entry_id, role)
                 VALUES ('event-base', 'unknown-phase', 'supporting'),
                        ('event-phase', 'unknown-base', 'supporting'),
                        ('event-visible', 'companion', 'supporting');
                 INSERT INTO scene_events (scene_id, event_id) VALUES ('s1', 'event-visible');",
            )
            .unwrap();
        }

        let list = result_json(
            &list_events(&server, ListEventsParams { kind: None, scene_id: None })
                .await
                .unwrap(),
        );
        let events = list["events"].as_array().unwrap();
        let missing_timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "missing-codex".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert!(missing_timeline.is_null());
        let mut outputs = Vec::new();
        for (event_id, codex_id) in [("event-base", "unknown-base"), ("event-phase", "unknown-phase")] {
            let listed = events.iter().find(|event| event["id"] == event_id).unwrap();
            assert_eq!(
                listed["primaryCharacter"],
                serde_json::Value::Null,
                "{event_id}"
            );

            let detail = result_json(
                &get_event_detail(
                    &server,
                    GetEventDetailParams {
                        event_id: event_id.into(),
                        scene_id: None,
                    },
                )
                .await
                .unwrap(),
            );
            assert_eq!(detail["primaryCharacter"], serde_json::Value::Null);
            assert_eq!(detail["location"], serde_json::Value::Null);
            assert!(detail["participants"].as_array().unwrap().is_empty());

            let timeline = result_json(
                &get_character_timeline(
                    &server,
                    GetCharacterTimelineParams {
                        codex_id: codex_id.into(),
                        scene_id: None,
                    },
                )
                .await
                .unwrap(),
            );
            assert_eq!(timeline, missing_timeline);
            outputs.extend([detail, timeline]);
        }

        let listed = events
            .iter()
            .find(|event| event["id"] == "event-visible")
            .unwrap();
        assert_eq!(listed["primaryCharacter"], "Hero");
        let detail = result_json(
            &get_event_detail(
                &server,
                GetEventDetailParams {
                    event_id: "event-visible".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(detail["primaryCharacter"], "Hero");
        assert_eq!(detail["location"], "Visible Place");
        assert_eq!(
            detail["participants"],
            serde_json::json!([{"codexId": "companion", "name": "Companion", "role": "supporting"}])
        );
        let timeline = result_json(
            &get_character_timeline(
                &server,
                GetCharacterTimelineParams {
                    codex_id: "hero".into(),
                    scene_id: None,
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(timeline["character"], "Hero");
        assert_eq!(timeline["events"][0]["id"], "event-visible");

        let state = result_json(
            &get_chronicle_state(
                &server,
                GetChronicleStateParams {
                    scene_id: Some("s1".into()),
                },
            )
            .await
            .unwrap(),
        );
        let characters = state["characters"].as_array().unwrap();
        let hero = characters
            .iter()
            .find(|character| character["codexId"] == "hero")
            .unwrap();
        assert_eq!(hero["name"], "Hero");
        assert_eq!(hero["location"], "Visible Place");

        outputs.extend([list, detail, timeline, state]);
        for output in outputs {
            let json = output.to_string();
            for hidden in [
                "unknown-base",
                "unknown-phase",
                "Unknown Base Person",
                "Unknown Phase Person",
            ] {
                assert!(!json.contains(hidden), "{hidden} leaked in {json}");
            }
        }
    }

    #[tokio::test]
    async fn chronicle_state_null_without_events() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        let res = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".to_string()),
            },
        )
        .await
        .unwrap();
        assert!(result_json(&res).is_null());
    }

    #[tokio::test]
    async fn create_event_hidden_codex_errors_match_missing_and_write_nothing() {
        let server = make_server(false);
        seed_codex_reference_visibility(&server);
        let before = event_write_counts(&server);
        let params = |field: &str, codex_id: &str| CreateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            title: "Event".to_string(),
            note: None,
            kind: None,
            primary_codex_id: (field == "primary").then(|| codex_id.to_string()),
            location_codex_id: (field == "location").then(|| codex_id.to_string()),
            start_time: Some(0),
            precision: Some("exact".to_string()),
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            secret: None,
            reveal_scene_id: None,
            participant_codex_ids: (field == "participant")
                .then(|| vec![codex_id.to_string()]),
            scene_ids: None,
        };

        for field in ["primary", "location", "participant"] {
            let missing = create_event(&server, params(field, "missing-codex"))
                .await
                .expect_err("missing Codex reference must fail");
            assert_eq!(event_write_counts(&server), before);
            for hidden_id in ["hidden-base", "unknown-override"] {
                let error = create_event(&server, params(field, hidden_id))
                    .await
                    .expect_err("hidden Codex reference must fail");
                assert_same_mcp_error(&error, &missing);
                assert_eq!(event_write_counts(&server), before, "field {field}");
            }
        }
    }

    #[tokio::test]
    async fn update_event_hidden_codex_errors_match_missing_and_write_nothing() {
        let server = make_server(false);
        seed_codex_reference_visibility(&server);
        seed_event(&server, "p1", "e1", "Original", "a0");
        let before_counts = event_write_counts(&server);
        let before_state = event_write_state(&server, "e1");
        let params = |field: &str, codex_id: &str| UpdateEventParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: "e1".to_string(),
            base_version: 0,
            title: None,
            note: None,
            kind: None,
            primary_codex_id: (field == "primary").then(|| Some(codex_id.to_string())),
            location_codex_id: (field == "location").then(|| Some(codex_id.to_string())),
            start_time: None,
            end_time: None,
            start_minute: None,
            end_minute: None,
            start_granularity: None,
            end_granularity: None,
            precision: None,
            secret: None,
            reveal_scene_id: None,
        };

        for field in ["primary", "location"] {
            let missing = update_event(&server, params(field, "missing-codex"))
                .await
                .expect_err("missing Codex reference must fail");
            assert_eq!(event_write_counts(&server), before_counts);
            for hidden_id in ["hidden-base", "unknown-override"] {
                let error = update_event(&server, params(field, hidden_id))
                    .await
                    .expect_err("hidden Codex reference must fail");
                assert_same_mcp_error(&error, &missing);
                assert_eq!(event_write_counts(&server), before_counts, "field {field}");
                assert_eq!(event_write_state(&server, "e1"), before_state);
            }
            assert_eq!(event_write_state(&server, "e1"), before_state);
        }
    }

    #[tokio::test]
    async fn set_participants_hidden_codex_errors_match_missing_and_write_nothing() {
        let server = make_server(false);
        seed_codex_reference_visibility(&server);
        seed_event(&server, "p1", "e1", "Original", "a0");
        let before_counts = event_write_counts(&server);
        let before_state = event_write_state(&server, "e1");
        let params = |codex_id: &str| SetParticipantsParams {
            request_id: uuid::Uuid::new_v4().to_string(),
            event_id: "e1".to_string(),
            base_version: 0,
            codex_entry_ids: vec![codex_id.to_string()],
        };
        let missing = set_event_participants(&server, params("missing-codex"))
            .await
            .expect_err("missing Codex reference must fail");
        assert_eq!(event_write_counts(&server), before_counts);
        for hidden_id in ["hidden-base", "unknown-override"] {
            let error = set_event_participants(&server, params(hidden_id))
                .await
                .expect_err("hidden Codex reference must fail");
            assert_same_mcp_error(&error, &missing);
            assert_eq!(event_write_counts(&server), before_counts);
            assert_eq!(event_write_state(&server, "e1"), before_state);
        }
    }

    #[tokio::test]
    async fn set_participants_rejections_match_the_chronicle_read_hidden_set() {
        let server = make_server(false);
        seed_codex_reference_visibility(&server);
        seed_event(&server, "p1", "e1", "Original", "a0");
        let read_hidden = {
            let conn = server.conn.lock().unwrap();
            crate::db::chronicle_hidden_codex_ids(&conn, "p1").unwrap()
        };
        assert_eq!(
            read_hidden,
            HashSet::from(["hidden-base".to_string(), "unknown-override".to_string()])
        );
        let missing = set_event_participants(
            &server,
            SetParticipantsParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                event_id: "e1".to_string(),
                base_version: 0,
                codex_entry_ids: vec!["missing-codex".to_string()],
            },
        )
        .await
        .expect_err("missing Codex reference must fail");
        let mut write_rejected = HashSet::new();

        for codex_id in ["hidden-base", "unknown-override", "hidden-phase", "visible"] {
            let before_counts = event_write_counts(&server);
            let before_state = event_write_state(&server, "e1");
            let base_version = scalar(&server, "SELECT version FROM events WHERE id = ?1", "e1");
            let result = set_event_participants(
                &server,
                SetParticipantsParams {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    event_id: "e1".to_string(),
                    base_version,
                    codex_entry_ids: vec![codex_id.to_string()],
                },
            )
            .await;
            match result {
                Err(error) => {
                    assert_same_mcp_error(&error, &missing);
                    write_rejected.insert(codex_id.to_string());
                    assert_eq!(event_write_counts(&server), before_counts);
                    assert_eq!(event_write_state(&server, "e1"), before_state);
                }
                Ok(_) => {
                    assert!(!read_hidden.contains(codex_id));
                    let conn = server.conn.lock().unwrap();
                    let count: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM event_participants
                             WHERE event_id = 'e1' AND codex_entry_id = ?1",
                            params![codex_id],
                            |row| row.get(0),
                        )
                        .unwrap();
                    assert_eq!(count, 1, "visible Codex reference must be persisted");
                }
            }
        }
        assert_eq!(write_rejected, read_hidden);
    }

    #[test]
    fn ai_output_judges_an_author_scene_before_the_old_scene_as_revealed() {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'P');
             INSERT INTO tree_nodes (id, project_id, node_type, title, status, parent_id, sort_order)
               VALUES ('s1', 'p1', 'scene', 'S1', 'draft', NULL, 1),
                      ('s2', 'p1', 'scene', 'S2', 'draft', NULL, 2);
             INSERT INTO events (id, project_id, title, reveal_scene_id, author_reveal_scene_id, created_at, updated_at)
               VALUES ('e-rev', 'p1', 'R', 's2', 's1', '', '');",
        )
        .unwrap();
        let ctx = reveal_scene_context(&conn, "p1", Some("s1")).unwrap();
        let mark = ctx.by_event_id.get("e-rev").expect("作者の欄の印");
        assert_eq!(mark.id, "s1", "作者の欄が旧欄より前の場面でも作者の欄を使う");
        assert_eq!(mark.revealed_to_reader, Some(true));
    }

    #[test]
    fn ai_output_without_the_author_column_follows_the_old_field() {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'P');
             INSERT INTO tree_nodes (id, project_id, node_type, title, status, parent_id, sort_order)
               VALUES ('s1', 'p1', 'scene', 'S1', 'draft', NULL, 1),
                      ('s2', 'p1', 'scene', 'S2', 'draft', NULL, 2);
             INSERT INTO events (id, project_id, title, reveal_scene_id, author_reveal_scene_id, created_at, updated_at)
               VALUES ('e-future', 'p1', 'F', 's2', NULL, '', ''),
                      ('e-past', 'p1', 'P', 's1', NULL, '', '');
             ALTER TABLE events DROP COLUMN author_reveal_scene_id;",
        )
        .unwrap();
        let ctx = reveal_scene_context(&conn, "p1", Some("s1")).unwrap();
        let future = ctx.by_event_id.get("e-future").expect("旧欄の印");
        assert_eq!(future.id, "s2");
        assert_eq!(future.revealed_to_reader, Some(false));
        let past = ctx.by_event_id.get("e-past").expect("旧欄の印");
        assert_eq!(past.id, "s1");
        assert_eq!(past.revealed_to_reader, Some(true));
    }

    #[tokio::test]
    async fn chronicle_state_shows_a_future_author_scene_as_not_revealed() {
        let server = make_server(false);
        seed_scene(&server, "p1", "s1");
        seed_scene(&server, "p1", "s2");
        {
            let conn = server.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO events (id, project_id, title, ordinal, kind, start_time, start_granularity, author_reveal_scene_id, created_at, updated_at)
                 VALUES ('e-future', 'p1', 'F', 'a0', 'generic', 5, 'day', 's2', datetime('now'), datetime('now'))",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO scene_events (scene_id, event_id) VALUES ('s1', 'e-future')",
                [],
            )
            .unwrap();
        }
        let state = get_chronicle_state(
            &server,
            GetChronicleStateParams {
                scene_id: Some("s1".to_string()),
            },
        )
        .await
        .unwrap();
        let json = result_json(&state);
        let event = json["recentEvents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["eventId"] == "e-future")
            .expect("現在の場面の出来事として出る");
        assert_eq!(event["revealScene"]["id"], "s2");
        assert_eq!(event["revealScene"]["revealedToReader"], false);
    }

    #[test]
    fn ai_output_judges_an_author_scene_after_the_current_scene_as_not_revealed() {
        let conn = crate::db::tests::make_simple_db();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'P');
             INSERT INTO tree_nodes (id, project_id, node_type, title, status, parent_id, sort_order)
               VALUES ('s1', 'p1', 'scene', 'S1', 'draft', NULL, 1),
                      ('s2', 'p1', 'scene', 'S2', 'draft', NULL, 2);
             INSERT INTO events (id, project_id, title, reveal_scene_id, author_reveal_scene_id, created_at, updated_at)
               VALUES ('e-author', 'p1', 'A', NULL, 's2', '', ''),
                      ('e-old', 'p1', 'O', 's1', NULL, '', ''),
                      ('e-both', 'p1', 'B', 's1', 's2', '', ''),
                      ('e-none', 'p1', 'N', NULL, NULL, '', '');",
        )
        .unwrap();

        // 現在の場面は s1。作者の欄の場面 s2 は、まだ読者に開示されていない。
        let ctx = reveal_scene_context(&conn, "p1", Some("s1")).unwrap();
        assert!(!ctx.scene_id_outside_reading_order);

        let author = ctx.by_event_id.get("e-author").expect("作者の欄の印");
        assert_eq!(author.id, "s2");
        assert_eq!(author.revealed_to_reader, Some(false));

        let both = ctx.by_event_id.get("e-both").expect("両方ある出来事の印");
        assert_eq!(both.id, "s2", "作者の欄が旧欄より優先される");
        assert_eq!(both.revealed_to_reader, Some(false));

        let old = ctx.by_event_id.get("e-old").expect("旧欄だけの印");
        assert_eq!(old.id, "s1");
        assert_eq!(old.revealed_to_reader, Some(true));

        assert!(!ctx.by_event_id.contains_key("e-none"), "どちらも無ければ印は無い");
    }
}
