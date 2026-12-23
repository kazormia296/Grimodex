//! An owned copy of a successful live read. Mappings and bindings have different
//! membership (archived Scenes, invalid bindings), so keep two independent tables.

use super::LiveProjectScopeRead;
use grimodex_core::narrative_project_scope_authority::{
    NarrativeProjectScopeAuthorityDigestsV1 as Digests,
    NarrativeProjectScopeAuthorityMappingV1 as Mapping,
    NarrativeProjectScopeAuthoritySourceV1 as Source,
    NarrativeProjectScopeAuthorityV1 as Authority,
};
use grimodex_core::narrative_scene_scope::{
    NarrativeSceneMaterialConstraintV1 as Material, NarrativeSceneQueryIdentityV1 as Identity,
    NarrativeSceneScopeBindingV1 as Binding, NarrativeScopeCompatibilityMarkerV1 as Marker,
    NarrativeScopeConstraintV1 as Constraint, NarrativeScopePrincipalV1 as Principal,
};
use std::io::{self, Write};

pub(crate) struct RegisteredScope {
    bytes: Vec<u8>,
    project_id: Span,
    source_kind: Span,
    source_key: Span,
    revision_token: Span,
    registry: Span,
    scope_registry_revision: Span,
    reading_order_revision: Span,
    story_time_order_revision: Span,
    mappings: Vec<MappingRow>,
    bindings: Vec<BindingRow>,
}

#[derive(Clone, Copy)]
struct Span(u32, u32);

struct MappingRow {
    scene_id: Span,
    reading_rank: u64,
    story_time_order: Span,
}

#[derive(Clone, Copy)]
enum Axis {
    Any,
    Exact(Span),
    Unresolved(Span),
}

struct BindingRow {
    scene_id: Span,
    incarnation: Span,
    marker: Marker,
    query: [Axis; 3],
    material: [Axis; 3],
    holder: Option<Span>,
    audience: Option<Span>,
    schema_version: u32,
    version: i64,
    source_token: Span,
    updated_at: Span,
}

// Measure and then write the same fields, without a temporary per string or row.
#[derive(Default)]
struct Arena {
    end: u32,
    bytes: Option<Vec<u8>>,
}

impl Write for Arena {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = u32::try_from(buf.len()).map_err(|_| io::ErrorKind::InvalidData)?;
        self.end = self
            .end
            .checked_add(len)
            .ok_or(io::ErrorKind::InvalidData)?;
        if let Some(bytes) = &mut self.bytes {
            bytes.extend_from_slice(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Arena {
    fn text(&mut self, value: &str) -> Option<Span> {
        let start = self.end;
        self.write_all(value.as_bytes()).ok()?;
        Some(Span(start, self.end))
    }

    // The nullable key of an unresolved story order is private to core.
    fn json(&mut self, value: &impl serde::Serialize) -> Option<Span> {
        let start = self.end;
        serde_json::to_writer(&mut *self, value).ok()?;
        Some(Span(start, self.end))
    }

    fn axis(&mut self, value: &Constraint) -> Option<Axis> {
        Some(match value {
            Constraint::Any => Axis::Any,
            Constraint::Exact { reference } => Axis::Exact(self.text(reference)?),
            Constraint::Unresolved { reason } => Axis::Unresolved(self.text(reason)?),
        })
    }

    fn principal(&mut self, value: &Principal) -> Option<Option<Span>> {
        Some(match value {
            Principal::Reader {} => None,
            Principal::Character { reference } => Some(self.text(reference)?),
        })
    }
}

impl RegisteredScope {
    pub(crate) fn encode(read: &LiveProjectScopeRead) -> Option<Self> {
        let mut measure = Arena::default();
        Self::pack(read, &mut measure)?;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(measure.end as usize).ok()?;
        let mut arena = Arena {
            end: 0,
            bytes: Some(bytes),
        };
        Self::pack(read, &mut arena)
    }

    fn pack(read: &LiveProjectScopeRead, arena: &mut Arena) -> Option<Self> {
        let authority = &read.authority;
        let mut mappings = Vec::new();
        let mut bindings = Vec::new();
        let copying = arena.bytes.is_some();
        if copying {
            mappings.try_reserve_exact(authority.mappings.len()).ok()?;
            bindings.try_reserve_exact(read.scene_bindings.len()).ok()?;
        }
        for mapping in &authority.mappings {
            let id = mapping.scene_ref.strip_prefix("scene:")?;
            if mapping.source_key.strip_prefix("project:scene:") != Some(id)
                || mapping.reading_order_ref.strip_prefix("reading:") != Some(id)
                || mapping.story_time_ref.strip_prefix("story:") != Some(id)
            {
                return None;
            }
            let row = MappingRow {
                scene_id: arena.text(id)?,
                reading_rank: mapping.reading_rank,
                story_time_order: arena.json(&mapping.story_time_order)?,
            };
            if copying {
                mappings.push(row);
            }
        }
        for (id, binding) in &read.scene_bindings {
            if id != &binding.scene_id || binding.project_id != authority.project_id {
                return None;
            }
            let query = &binding.query_identity;
            let material = &binding.material_constraint;
            let row = BindingRow {
                scene_id: arena.text(id)?,
                incarnation: arena.text(&binding.scene_incarnation_id)?,
                marker: binding.compatibility_marker,
                query: [
                    arena.axis(&query.timeline)?,
                    arena.axis(&query.worldline)?,
                    arena.axis(&query.narrative_layer)?,
                ],
                material: [
                    arena.axis(&material.timeline)?,
                    arena.axis(&material.worldline)?,
                    arena.axis(&material.narrative_layer)?,
                ],
                holder: arena.principal(&binding.knowledge_holder)?,
                audience: arena.principal(&binding.audience)?,
                schema_version: binding.schema_version,
                version: binding.version,
                source_token: arena.text(&binding.source_token)?,
                updated_at: arena.text(&binding.updated_at)?,
            };
            if copying {
                bindings.push(row);
            }
        }
        Some(Self {
            project_id: arena.text(&authority.project_id)?,
            source_kind: arena.text(&authority.source.source_kind)?,
            source_key: arena.text(&authority.source.source_key)?,
            revision_token: arena.text(&authority.source.revision_token)?,
            registry: arena.json(&authority.scope_registry)?,
            scope_registry_revision: arena.text(&authority.digests.scope_registry_revision)?,
            reading_order_revision: arena.text(&authority.digests.reading_order_revision)?,
            story_time_order_revision: arena.text(&authority.digests.story_time_order_revision)?,
            bytes: arena.bytes.take().unwrap_or_default(),
            mappings,
            bindings,
        })
    }

    pub(crate) fn decode(&self) -> anyhow::Result<LiveProjectScopeRead> {
        let arena = std::str::from_utf8(&self.bytes)?;
        let text = |Span(start, end)| &arena[start as usize..end as usize];
        let axis = |value| match value {
            Axis::Any => Constraint::Any,
            Axis::Exact(span) => Constraint::Exact {
                reference: text(span).to_owned(),
            },
            Axis::Unresolved(span) => Constraint::Unresolved {
                reason: text(span).to_owned(),
            },
        };
        let principal = |value| match value {
            None => Principal::Reader {},
            Some(span) => Principal::Character {
                reference: text(span).to_owned(),
            },
        };
        let mut mappings = Vec::with_capacity(self.mappings.len());
        for row in &self.mappings {
            let id = text(row.scene_id);
            mappings.push(Mapping {
                source_key: format!("project:scene:{id}"),
                scene_ref: format!("scene:{id}"),
                reading_order_ref: format!("reading:{id}"),
                story_time_ref: format!("story:{id}"),
                reading_rank: row.reading_rank,
                story_time_order: serde_json::from_str(text(row.story_time_order))?,
            });
        }
        let authority = Authority {
            project_id: text(self.project_id).to_owned(),
            source: Source {
                source_kind: text(self.source_kind).to_owned(),
                source_key: text(self.source_key).to_owned(),
                revision_token: text(self.revision_token).to_owned(),
            },
            scope_registry: serde_json::from_str(text(self.registry))?,
            mappings,
            digests: Digests {
                scope_registry_revision: text(self.scope_registry_revision).to_owned(),
                reading_order_revision: text(self.reading_order_revision).to_owned(),
                story_time_order_revision: text(self.story_time_order_revision).to_owned(),
            },
        };
        let mut scene_bindings = std::collections::BTreeMap::new();
        for row in &self.bindings {
            let binding = Binding {
                schema_version: row.schema_version,
                project_id: authority.project_id.clone(),
                scene_id: text(row.scene_id).to_owned(),
                scene_incarnation_id: text(row.incarnation).to_owned(),
                compatibility_marker: row.marker,
                query_identity: Identity {
                    timeline: axis(row.query[0]),
                    worldline: axis(row.query[1]),
                    narrative_layer: axis(row.query[2]),
                },
                material_constraint: Material {
                    timeline: axis(row.material[0]),
                    worldline: axis(row.material[1]),
                    narrative_layer: axis(row.material[2]),
                },
                knowledge_holder: principal(row.holder),
                audience: principal(row.audience),
                version: row.version,
                source_token: text(row.source_token).to_owned(),
                updated_at: text(row.updated_at).to_owned(),
            };
            scene_bindings.insert(binding.scene_id.clone(), binding);
        }
        Ok(LiveProjectScopeRead {
            authority,
            scene_bindings,
        })
    }
}
