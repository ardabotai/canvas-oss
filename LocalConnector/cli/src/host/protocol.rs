use super::chrome_find;
use crate::{osutil, Error};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt};

pub const PRODUCT_PRESENTATION_URL: &str = "https://canvas.ardabot.ai/appliance";
pub const LEGACY_PRESENTATION_URL: &str = "https://nova.ardabot.ai/appliance";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostConfig {
    pub session_id: String,
    pub url: String,
    pub mode: String,
    pub chrome: String,
}

#[derive(Clone, Debug)]
pub struct Location {
    pub dir: PathBuf,
    pub socket: PathBuf,
    pub port_file: PathBuf,
    pub lock: PathBuf,
    pub last_status: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LockState {
    Absent,
    Busy,
    Stale,
}

pub fn session_id(value: &str) -> Result<(), Error> {
    crate::seat::session_id(value)
}

pub fn uuid() -> String {
    let mut bytes = [0u8; 16];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

pub fn random_capability() -> String {
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

pub fn state_root() -> PathBuf {
    std::env::var_os("NOVA_LOCAL_STATE_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|home| PathBuf::from(home).join(".nova-local"))
        })
        .unwrap_or_else(|| std::env::temp_dir().join("nova-local"))
}

pub fn paths(session: &str) -> Result<Location, Error> {
    paths_in(&state_root(), session)
}

pub fn paths_in(root: &Path, session: &str) -> Result<Location, Error> {
    session_id(session)?;
    let dir = root.join("host").join(session);
    let socket = dir.join("live.sock");
    let port_file = dir.join("live.port");
    #[cfg(unix)]
    if socket.as_os_str().len() > 100 {
        return Err(Error::message("host_socket_path_too_long"));
    }
    Ok(Location {
        lock: dir.join("worker.lock"),
        last_status: dir.join("last-status.json"),
        socket,
        port_file,
        dir,
    })
}

pub fn write_last_status(location: &Location, status: &Value) -> Result<(), Error> {
    crate::osutil::write_private(&location.last_status, status.to_string().as_bytes())
        .map_err(|_| Error::message("unsafe_host_directory"))
}

pub fn read_last_status(location: &Location) -> Option<Value> {
    let bytes = fs::read(&location.last_status).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn clear_last_status(location: &Location) {
    let _ = fs::remove_file(&location.last_status);
}

pub fn private_directory(dir: &Path) -> Result<(), Error> {
    osutil::create_private_dir(dir).map_err(|_| Error::message("unsafe_host_directory"))
}

pub fn admit_url(url: &url::Url) -> Result<(), Error> {
    let local = url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
    let path = url.path().to_ascii_lowercase();
    if (url.as_str() != PRODUCT_PRESENTATION_URL
        && url.as_str() != LEGACY_PRESENTATION_URL
        && !local)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || path.starts_with("/agent")
        || path == "/preview"
        || path.starts_with("/preview/")
    {
        return Err(Error::message("invalid_presentation_url"));
    }
    Ok(())
}

pub fn admit_config(input: &Value) -> Result<HostConfig, Error> {
    let session_id = input["sessionID"]
        .as_str()
        .ok_or_else(|| Error::message("invalid_session_id"))?
        .to_owned();
    crate::seat::session_id(&session_id)?;
    let raw_url = input
        .get("presentationURL")
        .or_else(|| input.get("url"))
        .and_then(Value::as_str)
        .unwrap_or(PRODUCT_PRESENTATION_URL);
    let url = url::Url::parse(raw_url).map_err(|_| Error::message("invalid_presentation"))?;
    admit_url(&url)?;
    let mode = input
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("headless");
    if !matches!(mode, "headless" | "hidden") {
        return Err(Error::message("invalid_browser_mode"));
    }
    let env_chrome = std::env::var("NOVA_HOST_CHROME").ok();
    let chrome = chrome_find::resolve_chrome(
        input
            .get("chrome")
            .and_then(Value::as_str)
            .or(env_chrome.as_deref()),
    )?;
    Ok(HostConfig {
        session_id,
        url: url.to_string(),
        mode: mode.to_owned(),
        chrome,
    })
}

pub fn safe_error(message: &str) -> String {
    crate::seat::safe_error(message)
}

pub fn lock_state(lock: &Path) -> Result<LockState, Error> {
    match fs::symlink_metadata(lock) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(LockState::Absent),
        Err(_) => Err(Error::message("unsafe_host_lock")),
        Ok(meta) => {
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err(Error::message("unsafe_host_lock"));
            }
            #[cfg(unix)]
            if meta.uid() != unsafe { libc::geteuid() } {
                return Err(Error::message("unsafe_host_lock"));
            }
            let pid = match fs::read_to_string(lock.join("pid")) {
                Ok(text) => text.trim().parse::<u32>().ok().filter(|pid| *pid > 0),
                Err(_) => return Ok(LockState::Busy),
            };
            let Some(pid) = pid else {
                return Ok(LockState::Busy);
            };
            Ok(if osutil::pid_alive(pid) {
                LockState::Busy
            } else {
                LockState::Stale
            })
        }
    }
}

pub fn acquire_lock(lock: &Path) -> Result<(), Error> {
    if lock_state(lock)? == LockState::Stale {
        let _ = fs::remove_dir_all(lock);
    }
    #[cfg(unix)]
    match fs::DirBuilder::new().mode(0o700).create(lock) {
        Ok(()) => {}
        Err(_) => return Err(Error::message("host_already_running")),
    }
    #[cfg(not(unix))]
    match fs::create_dir(lock) {
        Ok(()) => {}
        Err(_) => return Err(Error::message("host_already_running")),
    }
    fs::write(lock.join("pid"), std::process::id().to_string())?;
    osutil::set_private_file_mode(&lock.join("pid"))?;
    Ok(())
}

pub fn release_lock(lock: &Path) {
    let _ = fs::remove_dir_all(lock);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn presentation_admission_matches_node_helper() {
        for url in [
            "file:///etc/passwd",
            "http://192.168.1.9/",
            "https://u:p@example.com/",
            "https://example.com/?token=secret",
            "https://example.com/#secret",
            "https://example.com/preview/secret",
            "https://example.com/agent",
            "http://127.0.0.1:3000/preview",
            "https://nova.ardabot.ai/",
            "https://nova.ardabot.ai/cast",
            "https://nova.ardabot.ai/cast?boot=6",
        ] {
            assert!(admit_url(&url::Url::parse(url).unwrap()).is_err(), "{url}");
        }
        assert!(admit_url(&url::Url::parse("http://127.0.0.1:3000/").unwrap()).is_ok());
        assert!(admit_url(&url::Url::parse(PRODUCT_PRESENTATION_URL).unwrap()).is_ok());
    }

    #[test]
    fn missing_chrome_is_a_safe_install_error() {
        let dir = tempfile::tempdir().unwrap();
        let err = admit_config(&json!({
            "sessionID": "studio",
            "presentationURL": PRODUCT_PRESENTATION_URL,
            "chrome": dir.path().join("missing").to_string_lossy(),
        }))
        .unwrap_err();
        assert_eq!(err.to_string(), "set_nova_host_chrome");
    }

    #[test]
    fn last_status_survives_a_vanished_worker_socket() {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("NOVA_LOCAL_STATE_DIR", dir.path());
        let location = paths("kitchen").unwrap();
        private_directory(&location.dir).unwrap();
        write_last_status(
            &location,
            &json!({
                "ok": false,
                "state": "failed",
                "error": "appliance_page_never_loaded",
                "reason": "appliance_page_never_loaded",
                "recoveryAttempts": 0,
                "videoCaptured": 0,
                "audioCaptured": 0
            }),
        )
        .unwrap();
        let last = read_last_status(&location).unwrap();
        assert_eq!(last["error"], "appliance_page_never_loaded");
        assert_eq!(last["videoCaptured"], 0);
        clear_last_status(&location);
        assert!(read_last_status(&location).is_none());
    }

    #[test]
    fn lock_reclaims_a_dead_owner_and_never_signals_it() {
        let dir = tempfile::tempdir().unwrap();
        let lock = dir.path().join("lock");
        private_directory(dir.path()).unwrap();
        acquire_lock(&lock).unwrap();
        assert_eq!(lock_state(&lock).unwrap(), LockState::Busy);
        assert!(acquire_lock(&lock).is_err());
        fs::write(lock.join("pid"), "99999999").unwrap();
        assert_eq!(lock_state(&lock).unwrap(), LockState::Stale);
        acquire_lock(&lock).unwrap();
        assert_eq!(lock_state(&lock).unwrap(), LockState::Busy);
        release_lock(&lock);
    }
}
