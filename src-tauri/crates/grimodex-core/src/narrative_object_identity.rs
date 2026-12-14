#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ObjectIdentityKind {
    Entity,
    Relation,
    Event,
}

impl ObjectIdentityKind {
    pub const ALL: [Self; 3] = [Self::Entity, Self::Relation, Self::Event];

    pub fn material_kind(&self) -> &'static str {
        match self {
            Self::Entity => "entity",
            Self::Relation => "relation",
            Self::Event => "event",
        }
    }

    pub fn key_prefix(&self) -> &'static str {
        match self {
            Self::Entity => "codex:",
            Self::Relation => "codex-relation:",
            Self::Event => "chronicle-event:",
        }
    }

    pub fn key(&self, id: &str) -> String {
        format!("{}{id}", self.key_prefix())
    }
}
