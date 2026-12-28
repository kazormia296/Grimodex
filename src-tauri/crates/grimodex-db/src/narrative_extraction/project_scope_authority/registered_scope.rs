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

#[derive(Debug, PartialEq)]
pub(crate) enum CopyError {
    Allocation(&'static str),
    Overflow,
    Identity,
    Serde,
}

type Packed<T> = Result<T, CopyError>;

#[cfg(test)]
thread_local! {
    pub(crate) static COPY_ATTEMPTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static DECODE_ATTEMPTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static COPY_FAULT: std::cell::Cell<&'static str> = const { std::cell::Cell::new("") };
}

#[cfg(test)]
pub(crate) fn with_copy_fault<T>(fault: &'static str, run: impl FnOnce() -> T) -> T {
    struct Restore(&'static str);
    impl Drop for Restore {
        fn drop(&mut self) {
            COPY_FAULT.set(self.0);
        }
    }
    let _restore = Restore(COPY_FAULT.replace(fault));
    run()
}

fn injected(site: &str) -> bool {
    #[cfg(test)]
    {
        COPY_FAULT.get() == site
    }
    #[cfg(all(not(test), feature = "nir1-c-query-test-seam"))]
    {
        std::env::var_os("NIR1_C_QUERY_TEST_SCOPE_COPY_FAULT").is_some_and(|value| value == site)
    }
    #[cfg(not(any(test, feature = "nir1-c-query-test-seam")))]
    {
        let _ = site;
        false
    }
}

fn reserve<T>(values: &mut Vec<T>, count: usize, site: &'static str) -> Packed<()> {
    if injected(site) {
        return Err(CopyError::Allocation(site));
    }
    values
        .try_reserve_exact(count)
        .map_err(|_| CopyError::Allocation(site))
}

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

#[derive(Clone, Copy, Debug, PartialEq)]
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
struct Arena<'a> {
    end: u32,
    bytes: Option<Vec<u8>>,
    // Sorted mapping ids, followed by sorted axis and principal strings.
    shared: Vec<(&'a str, Span)>,
    mapping_count: usize,
}

impl Write for Arena<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let len = u32::try_from(buf.len()).map_err(|_| io::ErrorKind::InvalidData)?;
        self.end = self
            .end
            .checked_add(len)
            .ok_or(io::ErrorKind::InvalidData)?;
        if let Some(bytes) = &mut self.bytes {
            if self.end as usize > bytes.capacity() {
                return Err(io::ErrorKind::InvalidData.into());
            }
            bytes.extend_from_slice(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> Arena<'a> {
    fn text(&mut self, value: &str) -> Packed<Span> {
        let start = self.end;
        self.write_all(value.as_bytes())
            .map_err(|_| CopyError::Overflow)?;
        Ok(Span(start, self.end))
    }

    fn scene(&mut self, id: &str) -> Packed<Span> {
        let ids = &self.shared[..self.mapping_count];
        match ids.binary_search_by_key(&id, |entry| entry.0) {
            Ok(i) => Ok(ids[i].1),
            Err(_) => self.text(id), // An archived Scene can still have a binding.
        }
    }

    fn reference(&mut self, value: &'a str) -> Packed<Span> {
        let strings = &self.shared[self.mapping_count..];
        match strings.binary_search_by_key(&value, |entry| entry.0) {
            Ok(i) => Ok(strings[i].1),
            Err(i) => {
                let span = self.text(value)?;
                self.shared.insert(self.mapping_count + i, (value, span));
                Ok(span)
            }
        }
    }

    // The nullable key of an unresolved story order is private to core.
    fn json(&mut self, value: &impl serde::Serialize) -> Packed<Span> {
        let start = self.end;
        // This writer's only I/O error is a span overflow.
        serde_json::to_writer(&mut *self, value).map_err(|error| {
            if error.is_io() {
                CopyError::Overflow
            } else {
                CopyError::Serde
            }
        })?;
        Ok(Span(start, self.end))
    }

    fn axis(&mut self, value: &'a Constraint) -> Packed<Axis> {
        Ok(match value {
            Constraint::Any => Axis::Any,
            Constraint::Exact { reference } => Axis::Exact(self.reference(reference)?),
            Constraint::Unresolved { reason } => Axis::Unresolved(self.reference(reason)?),
        })
    }

    fn principal(&mut self, value: &'a Principal) -> Packed<Option<Span>> {
        Ok(match value {
            Principal::Reader {} => None,
            Principal::Character { reference } => Some(self.reference(reference)?),
        })
    }
}

#[test]
fn registered_reads_share_axis_and_principal_spans() {
    let mut arena = Arena::default();
    let axis = Constraint::Exact {
        reference: "same".into(),
    };
    let unknown = Constraint::Unresolved {
        reason: "same".into(),
    };
    let character = Principal::Character {
        reference: "same".into(),
    };
    let Axis::Exact(span) = arena.axis(&axis).unwrap() else {
        unreachable!()
    };
    let Axis::Unresolved(reason) = arena.axis(&unknown).unwrap() else {
        unreachable!()
    };
    assert_eq!(span, reason);
    assert_eq!(arena.principal(&character).unwrap(), Some(span));
    assert_eq!(arena.end, 4);
}

impl RegisteredScope {
    pub(crate) fn capture(read: &LiveProjectScopeRead) -> anyhow::Result<Option<Self>> {
        #[cfg(test)]
        COPY_ATTEMPTS.set(COPY_ATTEMPTS.get() + 1);
        let result = Self::encode(read);
        #[cfg(all(not(test), feature = "nir1-c-query-test-seam"))]
        if let Some(path) = std::env::var_os("NIR1_C_QUERY_TEST_SCOPE_COPY_MARKER") {
            let mut marker = std::fs::File::create(path)?;
            match &result {
                Ok(_) => writeln!(marker, "present"),
                Err(CopyError::Allocation(site)) => write!(marker, "absent:{site}"),
                Err(CopyError::Overflow) => write!(marker, "absent:overflow"),
                Err(CopyError::Identity) => write!(marker, "absent:identity"),
                Err(CopyError::Serde) => write!(marker, "absent:serde"),
            }?;
        }
        match result {
            Ok(copy) => Ok(Some(copy)),
            Err(CopyError::Allocation(_) | CopyError::Overflow) => Ok(None),
            Err(CopyError::Identity) => anyhow::bail!("NIR1_GRAPH_SCOPE_COPY_IDENTITY"),
            Err(CopyError::Serde) => anyhow::bail!("NIR1_GRAPH_SCOPE_COPY_SERDE"),
        }
    }

    pub(crate) fn encode(read: &LiveProjectScopeRead) -> Packed<Self> {
        let mut arena = Arena::default();
        // Each binding contributes at most six axes and two principals.
        let entries = read
            .scene_bindings
            .len()
            .checked_mul(8)
            .and_then(|n| n.checked_add(read.authority.mappings.len()))
            .ok_or(CopyError::Overflow)?;
        reserve(&mut arena.shared, entries, "shared")?;
        if injected("overflow") {
            arena.end = u32::MAX;
        }
        if injected("identity") {
            return Err(CopyError::Identity);
        }
        if injected("serde") {
            return Err(CopyError::Serde);
        }
        Self::pack(read, &mut arena)?;
        let mut bytes = Vec::new();
        let measured = arena.end as usize;
        reserve(&mut bytes, measured, "arena")?;
        arena.end = 0;
        arena.shared.clear();
        arena.bytes = Some(bytes);
        let copy = Self::pack(read, &mut arena)?;
        debug_assert_eq!(copy.bytes.len(), measured);
        Ok(copy)
    }

    fn pack<'a>(read: &'a LiveProjectScopeRead, arena: &mut Arena<'a>) -> Packed<Self> {
        let authority = &read.authority;
        let mut mappings = Vec::new();
        let mut bindings = Vec::new();
        let copying = arena.bytes.is_some();
        if copying {
            reserve(&mut mappings, authority.mappings.len(), "mappings")?;
            reserve(&mut bindings, read.scene_bindings.len(), "bindings")?;
        }
        for mapping in &authority.mappings {
            let id = mapping
                .scene_ref
                .strip_prefix("scene:")
                .ok_or(CopyError::Identity)?;
            if mapping.source_key.strip_prefix("project:scene:") != Some(id)
                || mapping.reading_order_ref.strip_prefix("reading:") != Some(id)
                || mapping.story_time_ref.strip_prefix("story:") != Some(id)
            {
                return Err(CopyError::Identity);
            }
            let row = MappingRow {
                scene_id: arena.text(id)?,
                reading_rank: mapping.reading_rank,
                story_time_order: arena.json(&mapping.story_time_order)?,
            };
            arena.shared.push((id, row.scene_id));
            if copying {
                mappings.push(row);
            }
        }
        arena.shared.sort_unstable_by_key(|entry| entry.0);
        arena.mapping_count = arena.shared.len();
        for (id, binding) in &read.scene_bindings {
            if id != &binding.scene_id || binding.project_id != authority.project_id {
                return Err(CopyError::Identity);
            }
            let query = &binding.query_identity;
            let material = &binding.material_constraint;
            let row = BindingRow {
                scene_id: arena.scene(id)?,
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
        Ok(Self {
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
        #[cfg(test)]
        {
            DECODE_ATTEMPTS.set(DECODE_ATTEMPTS.get() + 1);
            if injected("decode") {
                anyhow::bail!("injected decode failure");
            }
        }
        #[cfg(all(not(test), feature = "nir1-c-query-test-seam"))]
        if injected("decode-oom") {
            // Exceed the worker's fixed query region with a real Rust allocation.
            std::hint::black_box(Vec::<u8>::with_capacity(16 * 1024 * 1024 + 1));
        }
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
        #[cfg(all(not(test), feature = "nir1-c-query-test-seam"))]
        if let Some(path) = std::env::var_os("NIR1_C_QUERY_TEST_SCOPE_COPY_MARKER") {
            let mut marker = std::fs::OpenOptions::new().append(true).open(path)?;
            writeln!(marker, "decoded")?;
        }
        Ok(LiveProjectScopeRead {
            authority,
            scene_bindings,
        })
    }
}
