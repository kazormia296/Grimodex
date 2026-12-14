#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum ObjectIdentityKind {
    Entity,
    Relation,
}

impl ObjectIdentityKind {
    pub const ALL: [Self; 2] = [Self::Entity, Self::Relation];

    pub fn material_kind(&self) -> &'static str {
        match self {
            Self::Entity => "entity",
            Self::Relation => "relation",
        }
    }

    pub fn key_prefix(&self) -> &'static str {
        match self {
            Self::Entity => "codex:",
            Self::Relation => "codex-relation:",
        }
    }

    pub fn key(&self, id: &str) -> String {
        format!("{}{id}", self.key_prefix())
    }
}
