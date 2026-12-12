use std::sync::Mutex;

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LegacyComponents {
    pub interception: bool,
    pub interception_fix: bool,
}

#[cfg(target_os = "windows")]
#[derive(serde::Deserialize)]
struct StatusResponse {
    action: String,
    components: LegacyComponents,
}

#[cfg(target_os = "windows")]
fn parse_status(bytes: &[u8]) -> Result<LegacyComponents, String> {
    let response: StatusResponse = serde_json::from_slice(bytes)
        .map_err(|error| format!("Invalid legacy driver status: {error}"))?;
    if response.action != "status" {
        return Err("Unexpected legacy driver helper response".into());
    }
    Ok(response.components)
}

/// Process-local result/checked flag. Reset on every application launch;
/// explicit rechecks replace the cached result, including a previous error.
#[derive(Default)]
pub(crate) struct LegacyProbeState(Mutex<Option<Result<LegacyComponents, String>>>);

impl LegacyProbeState {
    pub fn check(
        &self,
        refresh: bool,
        probe: impl FnOnce() -> Result<LegacyComponents, String>,
    ) -> Result<LegacyComponents, String> {
        let mut cached = self
            .0
            .lock()
            .map_err(|_| "Legacy driver status lock poisoned")?;
        if refresh || cached.is_none() {
            *cached = Some(probe());
        }
        cached.as_ref().unwrap().clone()
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn probe(resource_dir: &std::path::Path) -> Result<LegacyComponents, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let helper = crate::find_driver_helper("legacy", "status", resource_dir)?;
    let output = Command::new(helper)
        .arg("--status")
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("Cannot launch the legacy driver status helper: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "Legacy driver status helper failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    parse_status(&output.stdout)
}
