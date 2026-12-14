#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ObjectIdentityKind {
    Entity,
    Relation,
    Phase,
    StateChange,
}

impl ObjectIdentityKind {
    pub const ALL: [Self; 4] = [Self::Entity, Self::Relation, Self::Phase, Self::StateChange];

    pub fn material_kind(&self) -> &'static str {
        match self {
            Self::Entity => "entity",
            Self::Relation => "relation",
            Self::Phase => "phase",
            Self::StateChange => "state-change",
        }
    }

    pub fn key_prefix(&self) -> &'static str {
        match self {
            Self::Entity => "codex:",
            Self::Relation => "codex-relation:",
            Self::Phase => "codex-phase:",
            Self::StateChange => "codex-state-change:",
        }
    }

    pub fn key(&self, id: &str) -> String {
        format!("{}{id}", self.key_prefix())
    }
}
