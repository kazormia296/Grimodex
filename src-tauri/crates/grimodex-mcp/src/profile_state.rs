use serde::Deserialize;
use std::{fs, io::ErrorKind, path::Path};

const STATE_VERSION: u32 = 2;

/// The Native `PersistedProfileEgress` fields used by rows 2–5.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedProfileEgress {
    schema_version: u32,
    profile_id: String,
    #[serde(rename = "callerEpoch")]
    _caller_epoch: u64,
    restricted: bool,
    #[serde(default, rename = "handlesInvalidated")]
    _handles_invalidated: Option<bool>,
    #[serde(default, rename = "inFlightStopped")]
    _in_flight_stopped: Option<bool>,
}

/// Why the gate is closed under Native rows 2, 3, 5, and 6 or MCP-only row 7.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProfileClosedReason {
    Restricted,
    UnreadableFile,
    BrokenFile,
    PathUnavailable,
}

/// MCP gate for Native rows 1–6 and MCP-only row 7 in DR-MCP-3.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProfileGate {
    Open,
    Closed(ProfileClosedReason),
}

/// Read the current state according to Native `ProfileEgressState::new` rows
/// 1–6, with MCP-only row 7 requiring a usable path.
pub(crate) fn read_profile_gate(path: Option<&Path>) -> ProfileGate {
    use ProfileClosedReason::{BrokenFile, PathUnavailable, Restricted, UnreadableFile};
    use ProfileGate::{Closed, Open};

    let Some(path) = path.filter(|path| path.is_absolute()) else {
        return Closed(PathUnavailable);
    };
    let Some(parent) = path.parent() else {
        return Closed(PathUnavailable);
    };
    match fs::metadata(parent) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Closed(PathUnavailable),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Closed(PathUnavailable);
        }
        Err(_) => return Closed(UnreadableFile),
    }

    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == ErrorKind::NotFound => return Open,
        Err(_) => return Closed(UnreadableFile),
    };
    // serde_json can skip invalid UTF-8 inside unknown string fields.
    if std::str::from_utf8(&raw).is_err() {
        return Closed(BrokenFile);
    }
    let Ok(saved) = serde_json::from_slice::<PersistedProfileEgress>(&raw) else {
        return Closed(BrokenFile);
    };
    let profile_id = saved.profile_id.trim();
    if !matches!(saved.schema_version, 1 | STATE_VERSION)
        || profile_id.is_empty()
        || profile_id != saved.profile_id
    {
        return Closed(BrokenFile);
    }

    if saved.restricted {
        Closed(Restricted)
    } else {
        Open
    }
}

#[cfg(test)]
mod tests {
    use super::{read_profile_gate, ProfileClosedReason, ProfileGate};
    use std::{
        fs,
        path::{Path, PathBuf},
    };

    const UNRESTRICTED: &[u8] =
        br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":false}"#;
    const RESTRICTED_V2: &[u8] = br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":true,"handlesInvalidated":true,"inFlightStopped":true}"#;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("grimodex-mcp-profile-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).expect("create profile test directory");
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn unavailable_paths_close_the_gate() {
        let dir = TestDir::new();
        let missing_parent = dir.0.join("missing/profile-egress.json");
        let file_parent = dir.0.join("file");
        fs::write(&file_parent, b"").expect("create a non-directory parent");
        let child_of_file = file_parent.join("profile-egress.json");
        let closed = ProfileGate::Closed(ProfileClosedReason::PathUnavailable);

        assert_eq!(read_profile_gate(None), closed);
        assert_eq!(
            read_profile_gate(Some(Path::new("profile-egress.json"))),
            closed
        );
        assert_eq!(read_profile_gate(Some(&missing_parent)), closed);
        assert_eq!(read_profile_gate(Some(&child_of_file)), closed);
    }

    #[test]
    fn missing_file_opens_the_gate_without_creating_it() {
        let dir = TestDir::new();
        let path = dir.0.join("profile-egress.json");
        assert_eq!(read_profile_gate(Some(&path)), ProfileGate::Open);
        assert!(!path.exists());
    }

    #[test]
    fn directory_in_place_of_file_is_unreadable() {
        let dir = TestDir::new();
        assert_eq!(
            read_profile_gate(Some(&dir.0)),
            ProfileGate::Closed(ProfileClosedReason::UnreadableFile)
        );
    }

    #[test]
    fn broken_files_close_before_restricted_is_checked() {
        let cases: &[(&str, &[u8])] = &[
            ("broken JSON", b"{"),
            ("invalid UTF-8", b"{\"profileId\":\"\xff\",\"schemaVersion\":2,\"callerEpoch\":1,\"restricted\":false}"),
            ("invalid UTF-8 in an unknown field", b"{\"profileId\":\"profile\",\"schemaVersion\":2,\"callerEpoch\":1,\"restricted\":false,\"extra\":\"\xff\"}"),
            ("unknown version", br#"{"schemaVersion":3,"profileId":"profile","callerEpoch":1,"restricted":false}"#),
            ("empty profileId", br#"{"schemaVersion":2,"profileId":"","callerEpoch":1,"restricted":false}"#),
            ("leading whitespace in profileId", br#"{"schemaVersion":2,"profileId":" profile","callerEpoch":1,"restricted":false}"#),
            ("trailing whitespace in profileId", br#"{"schemaVersion":2,"profileId":"profile ","callerEpoch":1,"restricted":false}"#),
            ("missing callerEpoch", br#"{"schemaVersion":2,"profileId":"profile","restricted":false}"#),
            ("invalid stop bit", br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":false,"inFlightStopped":"true"}"#),
        ];
        let dir = TestDir::new();
        let path = dir.0.join("profile-egress.json");

        for (label, contents) in cases {
            fs::write(&path, contents).expect("write broken profile fixture");
            assert_eq!(
                read_profile_gate(Some(&path)),
                ProfileGate::Closed(ProfileClosedReason::BrokenFile),
                "{label}"
            );
            assert_eq!(fs::read(&path).expect("read profile fixture"), *contents);
        }
    }

    #[test]
    fn valid_profiles_follow_restricted_for_both_versions() {
        let restricted = ProfileGate::Closed(ProfileClosedReason::Restricted);
        let cases: &[(&str, &[u8], ProfileGate)] = &[
            ("v2 with both bits", RESTRICTED_V2, restricted),
            ("v1", br#"{"schemaVersion":1,"profileId":"profile","callerEpoch":1,"restricted":true}"#, restricted),
            ("v2 with missing stop bit", br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":true,"handlesInvalidated":true}"#, restricted),
            ("unrestricted with an unknown field", br#"{"schemaVersion":2,"profileId":"profile","callerEpoch":1,"restricted":false,"extra":true}"#, ProfileGate::Open),
        ];
        let dir = TestDir::new();
        let path = dir.0.join("profile-egress.json");

        for (label, contents, expected) in cases {
            fs::write(&path, contents).expect("write valid profile fixture");
            assert_eq!(read_profile_gate(Some(&path)), *expected, "{label}");
        }
    }

    #[test]
    fn reads_the_file_on_every_call() {
        let dir = TestDir::new();
        let path = dir.0.join("profile-egress.json");

        fs::write(&path, UNRESTRICTED).expect("write unrestricted profile");
        assert_eq!(read_profile_gate(Some(&path)), ProfileGate::Open);

        fs::write(&path, RESTRICTED_V2).expect("write restricted profile");
        assert_eq!(
            read_profile_gate(Some(&path)),
            ProfileGate::Closed(ProfileClosedReason::Restricted)
        );
    }
}
