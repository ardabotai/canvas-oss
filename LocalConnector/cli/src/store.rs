use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::error::Error;
use crate::osutil;

/// Filesystem store matching Node `~/.nova-local/state.json` (dir 0700, file 0600).
pub struct Store {
    pub path: PathBuf,
    pub value: Value,
}

impl Store {
    /// Lock before reading so mutations cannot save a stale state snapshot.
    pub fn open_locked(directory: impl AsRef<Path>) -> Result<(Self, Lock), Error> {
        let directory = directory.as_ref();
        osutil::create_private_dir(directory)?;
        let lock = Lock::acquire(&directory.join("state.json"))?;
        Ok((Self::open(directory)?, lock))
    }

    pub fn open(directory: impl AsRef<Path>) -> Result<Self, Error> {
        let directory = directory.as_ref();
        osutil::create_private_dir(directory)?;
        let path = directory.join("state.json");
        let value = match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text)?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                serde_json::json!({ "screens": {} })
            }
            Err(err) => return Err(err.into()),
        };
        Ok(Store { path, value })
    }

    pub fn save(&self) -> Result<(), Error> {
        osutil::write_private(&self.path, self.value.to_string().as_bytes())?;
        Ok(())
    }

    pub fn screens_mut(&mut self) -> Result<&mut serde_json::Map<String, Value>, Error> {
        let screens = self
            .value
            .as_object_mut()
            .ok_or_else(|| Error::message("Invalid connector state."))?
            .entry("screens")
            .or_insert_with(|| serde_json::json!({}));
        screens
            .as_object_mut()
            .ok_or_else(|| Error::message("Invalid connector state."))
    }

    pub fn screens(&self) -> &serde_json::Map<String, Value> {
        static EMPTY: std::sync::OnceLock<serde_json::Map<String, Value>> =
            std::sync::OnceLock::new();
        self.value
            .get("screens")
            .and_then(Value::as_object)
            .unwrap_or_else(|| EMPTY.get_or_init(Default::default))
    }
}

pub fn default_state_dir() -> PathBuf {
    std::env::var_os("NOVA_LOCAL_STATE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .unwrap_or_else(|| std::env::temp_dir().into_os_string());
            PathBuf::from(home).join(".nova-local")
        })
}

pub struct Lock {
    path: PathBuf,
}

impl Lock {
    pub fn acquire(state_path: &Path) -> Result<Self, Error> {
        let path = lock_path(state_path);
        acquire_inner(&path)?;
        Ok(Lock { path })
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn lock_path(state_path: &Path) -> PathBuf {
    let mut path = state_path.as_os_str().to_os_string();
    path.push(".lock");
    PathBuf::from(path)
}

fn acquire_inner(path: &Path) -> Result<(), Error> {
    match osutil::open_private_write(path, true) {
        Ok(mut file) => {
            write!(file, "{}", std::process::id())?;
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            let mut text = String::new();
            File::open(path)?.read_to_string(&mut text)?;
            let pid = text
                .trim()
                .parse::<u32>()
                .map_err(|_| Error::message("Invalid connector lock; inspect it manually."))?;
            if pid < 1 {
                return Err(Error::message(
                    "Invalid connector lock; inspect it manually.",
                ));
            }
            if !osutil::pid_alive(pid) {
                fs::remove_file(path)?;
                return acquire_inner(path);
            }
            Err(Error::message(
                "Another Canvas connector is running. Use its MCP session or stop it first.",
            ))
        }
        Err(err) => Err(err.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn round_trips_private_state() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        store.value["screens"]["id"] = serde_json::json!({"name":"TV","token":"secret"});
        store.save().unwrap();
        let loaded = Store::open(dir.path()).unwrap();
        assert_eq!(loaded.value["screens"]["id"]["token"], "secret");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta = fs::metadata(&loaded.path).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn locked_open_checks_exclusion_before_reading_state_and_releases_on_failure() {
        let dir = tempdir().unwrap();
        let state_path = dir.path().join("state.json");
        fs::write(&state_path, "invalid JSON").unwrap();
        let lock = Lock::acquire(&state_path).unwrap();
        let error = Store::open_locked(dir.path()).err().unwrap();
        assert!(error.to_string().contains("Another Canvas connector"));
        assert!(lock_path(&state_path).exists());
        drop(lock);
        assert!(Store::open_locked(dir.path()).is_err());
        assert!(!lock_path(&state_path).exists());
        fs::write(&state_path, r#"{"screens":{}}"#).unwrap();
        let (store, lock) = Store::open_locked(dir.path()).unwrap();
        store.save().unwrap();
        assert!(lock_path(&state_path).exists());
        drop(lock);
        assert!(!lock_path(&state_path).exists());
    }

    #[test]
    fn stale_lock_is_replaced() {
        let dir = tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let path = lock_path(&store.path);
        fs::write(&path, "999999").unwrap();
        let _lock = Lock::acquire(&store.path).unwrap();
        assert!(path.exists());
    }
}
