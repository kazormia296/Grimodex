//! Application-owned consent for Mastra's automatic observer and reflector.
//! Only the disclosed identities persist. The renderer cannot write these files via settings.
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{ensure, Result};
use grimodex_ai::{AiProvider, AiSettings};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::profile_egress::ProfileEgressState;

const POLICY_VERSION: &str = "mastra-memory/1";
const DENIED: &str = "MASTRA_MEMORY_CONSENT_REQUIRED";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Role {
    #[serde(rename = "memory_observer")]
    Observer,
    #[serde(rename = "memory_reflector")]
    Reflector,
}

impl Role {
    pub fn from_path(path: &str) -> Option<Self> {
        match path {
            "memory_observer" => Some(Self::Observer),
            "memory_reflector" => Some(Self::Reflector),
            _ => None,
        }
    }

    fn filename(self) -> &'static str {
        match self {
            Self::Observer => "mastra-observer-consent.json",
            Self::Reflector => "mastra-reflector-consent.json",
        }
    }
}

pub(crate) fn require_role(path: &str) -> Result<Role> {
    Role::from_path(path).ok_or_else(|| anyhow::anyhow!("MASTRA_MEMORY_ROLE_REQUIRED"))
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    pub provider: Option<AiProvider>,
    pub model: Option<String>,
    pub endpoint_id: Option<String>,
    pub api_variant: Option<String>,
    pub expected_ollama_endpoint: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Identity {
    pub policy_version: String,
    pub route: Role,
    pub provider: AiProvider,
    pub destination: String,
}

impl Identity {
    pub fn from_effective(
        role: Role,
        settings: &AiSettings,
        variant: Option<&str>,
    ) -> Result<Self> {
        Ok(Self {
            policy_version: POLICY_VERSION.into(),
            route: role,
            provider: settings.provider.clone(),
            destination: settings.provider.disclosed_chat_destination(
                settings.endpoints(),
                &settings.model,
                variant,
            )?,
        })
    }
}

impl Selection {
    fn effective(&self, settings: AiSettings) -> Result<AiSettings> {
        if let Some(endpoint_id) = &self.endpoint_id {
            ensure!(
                !endpoint_id.is_empty() && settings.has_openai_compatible_endpoint(endpoint_id),
                "{DENIED}"
            );
        }
        let effective = grimodex_ai::apply_provider_override(
            settings,
            self.model.as_deref(),
            self.provider.clone(),
            self.endpoint_id.as_deref(),
        );
        grimodex_ai::validate_expected_ollama_endpoint(
            &effective.provider,
            &effective.ollama_endpoint,
            self.expected_ollama_endpoint.as_deref(),
        )
        .map_err(|_| anyhow::anyhow!("{DENIED}"))?;
        Ok(effective)
    }

    fn identity(&self, role: Role, effective: &AiSettings) -> Result<Identity> {
        let variant = grimodex_ai::resolve_api_variant(
            self.api_variant.as_deref(),
            effective,
            &effective.model,
        );
        Identity::from_effective(role, effective, variant.as_deref())
    }

    fn resolve(&self, role: Role, settings: AiSettings) -> Result<Identity> {
        self.identity(role, &self.effective(settings)?)
    }
}

#[derive(Serialize)]
pub(crate) struct ConsentStatus {
    pub identity: Identity,
    pub accepted: bool,
}

pub(crate) struct Store {
    directory: PathBuf,
    lock: Mutex<()>,
    #[cfg(test)]
    lock_waiting: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    observer_generation: watch::Sender<()>,
    reflector_generation: watch::Sender<()>,
}

impl Store {
    pub fn new(directory: &Path) -> Self {
        Self {
            directory: directory.to_owned(),
            lock: Mutex::new(()),
            #[cfg(test)]
            lock_waiting: Mutex::new(None),
            observer_generation: watch::channel(()).0,
            reflector_generation: watch::channel(()).0,
        }
    }

    fn changes(&self, role: Role) -> &watch::Sender<()> {
        match role {
            Role::Observer => &self.observer_generation,
            Role::Reflector => &self.reflector_generation,
        }
    }

    fn locked<T>(&self, run: impl FnOnce() -> Result<T>) -> Result<T> {
        #[cfg(test)]
        if let Some(waiting) = self.lock_waiting.lock().unwrap().take() {
            let _ = waiting.send(());
        }
        let _guard = self.lock.lock().map_err(|_| anyhow::anyhow!("{DENIED}"))?;
        run()
    }

    fn current_settings(&self) -> Result<AiSettings> {
        let mut settings: AiSettings = match fs::read(self.directory.join("ai-settings.json")) {
            Ok(raw) => serde_json::from_slice(&raw).map_err(|_| anyhow::anyhow!("{DENIED}"))?,
            Err(err) if err.kind() == ErrorKind::NotFound => AiSettings::default(),
            Err(_) => anyhow::bail!("{DENIED}"),
        };
        settings.normalize_openai_compatible();
        Ok(settings)
    }

    fn recorded(&self, role: Role) -> Result<Option<Identity>> {
        match fs::read(self.directory.join(role.filename())) {
            Ok(raw) => Ok(serde_json::from_slice(&raw).unwrap_or(None)),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => anyhow::bail!("{DENIED}"),
        }
    }

    fn persist(&self, role: Role, identity: Option<&Identity>) -> Result<()> {
        fs::create_dir_all(&self.directory)?;
        let path = self.directory.join(role.filename());
        let stage = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let result = (|| -> Result<()> {
            let mut file = fs::File::create_new(&stage)?;
            file.write_all(&serde_json::to_vec(&identity)?)?;
            file.sync_all()?;
            drop(file);
            grimodex_db::fs_replace::retry_replace(|| {
                grimodex_db::backup_restore::atomic_replace(&stage, &path)
            })?;
            super::profile_egress::sync_parent_directory(&self.directory)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(stage);
        }
        self.changes(role).send_replace(());
        result
    }

    pub fn status(&self, role: Role, selection: &Selection) -> Result<ConsentStatus> {
        self.locked(|| {
            let identity = selection.resolve(role, self.current_settings()?)?;
            let accepted = self.recorded(role)?.as_ref() == Some(&identity);
            Ok(ConsentStatus { identity, accepted })
        })
    }

    pub fn accept_if(
        &self,
        role: Role,
        selection: &Selection,
        displayed: &Identity,
        current: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        self.locked(|| {
            ensure!(
                selection.resolve(role, self.current_settings()?)? == *displayed,
                "{DENIED}"
            );
            current()?;
            self.persist(role, Some(displayed))
        })
    }

    pub fn revoke(&self, role: Role) -> Result<()> {
        self.locked(|| self.persist(role, None))
    }

    pub fn when_authorized<T>(
        &self,
        role: Role,
        selection: &Selection,
        actual: Option<&Identity>,
        run: impl FnOnce(watch::Receiver<()>, &AiSettings) -> Result<T>,
    ) -> Result<T> {
        self.locked(|| {
            let effective = selection.effective(self.current_settings()?)?;
            let identity = selection.identity(role, &effective)?;
            ensure!(
                actual.is_none_or(|actual| actual == &identity)
                    && self.recorded(role)?.as_ref() == Some(&identity),
                "{DENIED}"
            );
            run(self.changes(role).subscribe(), &effective)
        })
    }

    // Invalidate before changing the AI settings, so an interrupted settings write
    // cannot revive an older consent after the provider or endpoint changes back.
    pub fn write_ai_settings(
        &self,
        settings: &AiSettings,
        profile_egress: &ProfileEgressState,
    ) -> Result<()> {
        let update = || {
            let previous = self.current_settings();
            let mut next = settings.clone();
            next.normalize_openai_compatible();
            for role in [Role::Observer, Role::Reflector] {
                if let Some(grant) = self.recorded(role)? {
                    let still_current = previous.as_ref().ok().is_some_and(|old| {
                        if old.provider != next.provider {
                            return false;
                        }
                        let route_changed = |endpoint_id: Option<&str>| {
                            // Also cover per-call API variants and endpoints selected by id.
                            [None, Some("responses"), Some("v1")].iter().any(|variant| {
                                let selected = Selection {
                                    provider: Some(grant.provider.clone()),
                                    endpoint_id: endpoint_id.map(String::from),
                                    api_variant: variant.map(String::from),
                                    ..Selection::default()
                                };
                                selected.resolve(role, old.clone()).ok().as_ref() == Some(&grant)
                                    && selected.resolve(role, next.clone()).ok().as_ref()
                                        != Some(&grant)
                            })
                        };
                        !route_changed(None)
                            && !(grant.provider == AiProvider::OpenaiCompatible
                                && old
                                    .openai_compatible_endpoints
                                    .iter()
                                    .any(|entry| route_changed(Some(&entry.id))))
                    });
                    if !still_current {
                        self.persist(role, None)?;
                    }
                }
            }
            grimodex_ai::write_ai_settings(&self.directory.join("ai-settings.json"), settings)
        };
        // Background audit can enter SQLite under consent, and DB commits can take profile state.
        self.locked(|| profile_egress.with_route_update(update))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Backend;
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    // Two workers: the save task must keep running while this task blocks on a
    // channel, so that no std lock guard is held across an await.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn saving_ai_settings_waits_for_consent_without_holding_profile_locks() {
        let root =
            std::env::temp_dir().join(format!("grimodex-settings-lock-{}", uuid::Uuid::new_v4()));
        let backend =
            Arc::new(Backend::new(root.to_string_lossy().into_owned(), None, None).unwrap());
        let consent = &backend.state.mastra_memory_consent;
        let profile = &backend.state.profile_egress;
        let (waiting, reached_consent) = mpsc::channel();
        *consent.lock_waiting.lock().unwrap() = Some(waiting);
        let settings = serde_json::to_value(AiSettings::default()).unwrap();

        let (admission, save) = {
            let _consent = consent.lock.lock().unwrap();
            let saver = Arc::clone(&backend);
            let save = tokio::spawn(async move { saver.save_ai_settings(settings).await });
            reached_consent
                .recv_timeout(Duration::from_secs(60))
                .expect("settings save did not reach consent");
            (
                profile.with_route_capture_commit(|| Ok(profile.status())),
                save,
            )
        };

        save.await.unwrap().unwrap();
        fs::remove_dir_all(root).unwrap();
        assert!(
            admission.is_ok(),
            "profile locks were held while waiting for consent"
        );
    }
}
