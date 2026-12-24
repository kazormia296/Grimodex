use std::path::{Path, PathBuf};

use grimodex_db::profile_lease::{try_acquire_shared, ProfileLease, ProfileLeaseError};

use crate::profile_state::{read_profile_gate, ProfileClosedReason, ProfileGate};

pub(crate) struct ProfilePaths {
    pub(crate) state_file: PathBuf,
    pub(crate) user_data: PathBuf,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AdmissionDenied {
    PathUnavailable,
    LeaseBusy,
    LeaseUnavailable,
    Profile(ProfileClosedReason),
}

/// Use the explicit state file or derive it from the explicitly supplied
/// license file. The default license location may be outside Electron userData.
pub(crate) fn resolve_profile_paths(
    explicit_state_file: Option<&Path>,
    explicit_license_file: Option<&Path>,
) -> Option<ProfilePaths> {
    let path = explicit_state_file.or(explicit_license_file)?;
    if !path.is_absolute() {
        return None;
    }
    let user_data = path.parent()?.to_path_buf();
    let state_file = explicit_state_file
        .map_or_else(|| user_data.join("profile-egress.json"), Path::to_path_buf);
    Some(ProfilePaths { state_file, user_data })
}

/// Acquire a fresh shared lease before reading the current profile state.
/// The caller holds it while opening the work and executing the tool,
/// then hands it to the reply slot when one is present.
pub(crate) fn admit(paths: Option<&ProfilePaths>) -> Result<ProfileLease, AdmissionDenied> {
    let paths = paths.ok_or(AdmissionDenied::PathUnavailable)?;
    let lease = try_acquire_shared(&paths.user_data).map_err(|error| match error {
        ProfileLeaseError::Busy => AdmissionDenied::LeaseBusy,
        ProfileLeaseError::Unavailable(_) => AdmissionDenied::LeaseUnavailable,
    })?;
    match read_profile_gate(Some(&paths.state_file)) {
        ProfileGate::Open => Ok(lease),
        ProfileGate::Closed(reason) => Err(AdmissionDenied::Profile(reason)),
    }
}

#[cfg(test)]
mod tests {
    use super::{admit, resolve_profile_paths, AdmissionDenied, ProfilePaths};
    use crate::profile_state::ProfileClosedReason;
    use grimodex_db::profile_lease::{lock_path, try_acquire_exclusive, LeaseMode, ProfileLeaseError};
    use std::{fs, path::Path};

    fn test_paths() -> ProfilePaths {
        let user_data =
            std::env::temp_dir().join(format!("grimodex-mcp-admit-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&user_data).expect("create profile test directory");
        ProfilePaths {
            state_file: user_data.join("profile-egress.json"),
            user_data,
        }
    }

    #[test]
    fn resolve_prefers_the_explicit_state_file() {
        let user_data = std::env::temp_dir().join("explicit-profile");
        let state = user_data.join("custom-state.json");
        let license = std::env::temp_dir().join("legacy-profile/license.json");

        for explicit_license in [None, Some(license.as_path())] {
            let resolved = resolve_profile_paths(Some(&state), explicit_license)
                .expect("resolve explicit profile state");
            assert_eq!(resolved.state_file, state);
            assert_eq!(resolved.user_data, user_data);
        }
    }

    #[test]
    fn resolve_derives_from_the_explicit_license_file() {
        let user_data = std::env::temp_dir().join("legacy-profile");
        let license = user_data.join("license.json");
        let resolved = resolve_profile_paths(None, Some(&license))
            .expect("derive profile state from explicit license");
        assert_eq!(resolved.state_file, user_data.join("profile-egress.json"));
        assert_eq!(resolved.user_data, user_data);
    }

    #[test]
    fn resolve_rejects_missing_relative_and_parentless_paths() {
        let relative = Path::new("relative/file.json");
        let temp = std::env::temp_dir();
        let root = temp.ancestors().last().expect("temporary directory root");
        let absolute_license = temp.join("license.json");
        assert!(resolve_profile_paths(None, None).is_none());
        assert!(resolve_profile_paths(Some(relative), None).is_none());
        assert!(resolve_profile_paths(None, Some(relative)).is_none());
        assert!(resolve_profile_paths(Some(relative), Some(&absolute_license)).is_none());
        assert!(resolve_profile_paths(Some(root), None).is_none());
        assert!(resolve_profile_paths(None, Some(root)).is_none());
    }

    #[test]
    fn admit_holds_a_shared_lease_when_state_is_missing() {
        let paths = test_paths();
        let lease = admit(Some(&paths)).expect("admit without a state file");
        assert_eq!(lease.mode(), LeaseMode::Shared);
        assert!(matches!(
            try_acquire_exclusive(&paths.user_data),
            Err(ProfileLeaseError::Busy)
        ));
    }

    #[test]
    fn admit_denies_when_an_exclusive_lease_is_held() {
        let paths = test_paths();
        let _exclusive =
            try_acquire_exclusive(&paths.user_data).expect("hold the exclusive lease");
        assert_eq!(
            admit(Some(&paths)).expect_err("exclusive lease prevents admission"),
            AdmissionDenied::LeaseBusy
        );
    }

    #[test]
    fn admit_releases_the_lease_when_the_profile_is_restricted() {
        let paths = test_paths();
        fs::write(
            &paths.state_file,
            br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":true}"#,
        )
        .expect("write restricted profile");
        assert_eq!(
            admit(Some(&paths)).expect_err("restricted profile prevents admission"),
            AdmissionDenied::Profile(ProfileClosedReason::Restricted)
        );
        assert!(try_acquire_exclusive(&paths.user_data).is_ok());
    }

    #[test]
    fn admit_denies_without_profile_paths() {
        assert_eq!(
            admit(None).expect_err("missing profile paths prevent admission"),
            AdmissionDenied::PathUnavailable
        );
    }

    #[test]
    fn admit_denies_when_the_lock_path_is_a_directory() {
        let paths = test_paths();
        fs::create_dir(lock_path(&paths.user_data)).expect("create directory at the lock path");
        assert_eq!(
            admit(Some(&paths)).expect_err("directory cannot be used as a lock file"),
            AdmissionDenied::LeaseUnavailable
        );
    }

    #[test]
    fn admit_reopens_the_lock_for_every_call() {
        let paths = test_paths();
        let first = admit(Some(&paths)).expect("first shared lease");
        let second = admit(Some(&paths)).expect("second shared lease");
        drop(first);
        assert!(matches!(
            try_acquire_exclusive(&paths.user_data),
            Err(ProfileLeaseError::Busy)
        ));
        drop(second);
        assert!(try_acquire_exclusive(&paths.user_data).is_ok());
    }

    #[test]
    fn admit_rereads_state_and_denies_a_broken_file() {
        let paths = test_paths();
        let _first = admit(Some(&paths)).expect("admit before state file is written");
        fs::write(&paths.state_file, b"{").expect("write broken profile state");
        assert_eq!(
            admit(Some(&paths)).expect_err("broken profile state prevents admission"),
            AdmissionDenied::Profile(ProfileClosedReason::BrokenFile)
        );
    }
}
