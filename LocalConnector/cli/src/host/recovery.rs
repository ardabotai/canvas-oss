//! Appliance recovery reuses the browser's existing committed-board store.
//! No new source/draft journal, credentials export, or browser profile sharing.
use super::protocol::{self, HostConfig};
use crate::{osutil, Error};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub fn checkpoint_path(config: &HostConfig) -> Result<Option<PathBuf>, Error> {
    let location = protocol::paths(&config.session_id)?;
    checkpoint_path_in(&location.dir, &config.url)
}

fn checkpoint_path_in(directory: &Path, presentation: &str) -> Result<Option<PathBuf>, Error> {
    let url =
        url::Url::parse(presentation).map_err(|_| Error::message("invalid_presentation_url"))?;
    protocol::admit_url(&url)?;
    if url.path() != "/appliance" {
        return Ok(None);
    }
    // Separate origins and host sessions cannot inherit each other's boards or owners.
    let digest = Sha256::digest(url.origin().ascii_serialization().as_bytes());
    let origin = digest[..12]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    // Retain the existing checkpoint filename, but never create or open its
    // former sibling Chrome profile. Only approved workspace data is restored.
    let path = directory.join(format!("appliance-profile-v1-{origin}.approved.json"));
    osutil::create_private_dir(directory)?;
    Ok(Some(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_scopes_session_and_origin_without_creating_a_browser_profile() {
        let root = tempfile::tempdir().unwrap();
        let first = checkpoint_path_in(
            &root.path().join("screen-a"),
            protocol::PRODUCT_PRESENTATION_URL,
        )
        .unwrap()
        .unwrap();
        assert!(!first.exists());
        std::fs::write(&first, b"approved").unwrap();
        let again = checkpoint_path_in(
            &root.path().join("screen-a"),
            protocol::PRODUCT_PRESENTATION_URL,
        )
        .unwrap()
        .unwrap();
        assert_eq!(first, again);
        assert_eq!(std::fs::read(&again).unwrap(), b"approved");
        let other = checkpoint_path_in(
            &root.path().join("screen-b"),
            protocol::PRODUCT_PRESENTATION_URL,
        )
        .unwrap()
        .unwrap();
        assert_ne!(first, other);
        let legacy = checkpoint_path_in(
            &root.path().join("screen-a"),
            protocol::LEGACY_PRESENTATION_URL,
        )
        .unwrap()
        .unwrap();
        assert_ne!(first, legacy);
        assert_eq!(
            std::fs::read_dir(root.path().join("screen-a"))
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn non_appliance_and_preview_pages_never_receive_a_checkpoint() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(
            checkpoint_path_in(root.path(), "http://127.0.0.1:1234/fixture").unwrap(),
            None
        );
        assert!(checkpoint_path_in(root.path(), "https://canvas.ardabot.ai/preview").is_err());
        assert!(
            checkpoint_path_in(root.path(), "https://canvas.ardabot.ai/appliance?draft=1").is_err()
        );
        assert!(checkpoint_path_in(root.path(), "https://example.com/appliance").is_err());
    }
}

const MAX_CHECKPOINT_BYTES: u64 = 10 * 1024 * 1024;

// Match JavaScript string.length in the authored workspace schema. UTF-8 bytes
// remain separately bounded by MAX_CHECKPOINT_BYTES at the file boundary.
fn js_length(s: &str) -> usize {
    s.encode_utf16().count()
}

fn valid_workspace(w: &serde_json::Value) -> bool {
    use serde_json::Value;
    let Some(object) = w.as_object() else {
        return false;
    };
    if object.keys().any(|k| {
        !["version", "savedAt", "revision", "focusedID", "components"].contains(&k.as_str())
    }) || w["version"] != 2
        || w["revision"].as_u64().is_none()
        || object
            .get("savedAt")
            .is_some_and(|v| v.as_f64().is_none_or(|n| !n.is_finite() || n < 0.0))
    {
        return false;
    }
    let Some(components) = w["components"].as_array() else {
        return false;
    };
    if components.len() > 32 {
        return false;
    }
    let mut ids = std::collections::HashSet::new();
    let component = |c: &Value, slot: bool| {
        let allowed = if slot {
            &["id", "title", "format", "source", "data", "version"][..]
        } else {
            &[
                "id",
                "title",
                "format",
                "source",
                "data",
                "version",
                "state",
                "stateRevision",
                "template",
                "slots",
            ][..]
        };
        c.as_object()
            .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
            && c["id"].as_str().is_some_and(|s| {
                s.len() == 36 && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            })
            && c["title"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && js_length(s) <= 100)
            && matches!(c["format"].as_str(), Some("html" | "react"))
            && c["source"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && js_length(s) <= if slot { 64000 } else { 240000 })
            && c["version"].as_u64().is_some_and(|n| n > 0)
            && c["data"].is_object()
            && js_length(&c["data"].to_string()) <= 32000
            && (slot
                || (c["state"].is_object()
                    && js_length(&c["state"].to_string()) <= 32000
                    && c["stateRevision"].as_u64().is_some()))
    };
    for c in components {
        if !component(c, false) || !ids.insert(c["id"].as_str().unwrap_or("")) {
            return false;
        }
        if let Some(slots) = c.get("slots") {
            let Some(slots) = slots.as_object() else {
                return false;
            };
            if slots.len() > 8
                || slots.iter().any(|(name, c)| {
                    name.is_empty()
                        || name.len() > 64
                        || !name.bytes().all(|b| {
                            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-'
                        })
                        || !component(c, true)
                })
            {
                return false;
            }
        }
    }
    if components.is_empty() {
        w["focusedID"].is_null()
    } else {
        w["focusedID"].as_str().is_some_and(|id| ids.contains(id))
    }
}

fn valid_checkpoint(value: &serde_json::Value, config: &HostConfig) -> bool {
    value.as_object().is_some_and(|o| o.len() == 5)
        && value["version"] == 1
        && value["sessionID"] == config.session_id
        && value["presentation"] == config.url
        && value["tabID"].as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 80
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && valid_workspace(&value["workspace"])
}

fn read_checkpoint(path: &Path, config: &HostConfig) -> Option<serde_json::Value> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > MAX_CHECKPOINT_BYTES
    {
        return None;
    }
    let value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    valid_checkpoint(&value, config).then_some(value)
}

fn persist_checkpoint(path: &Path, value: &serde_json::Value, config: &HostConfig) -> bool {
    persist_checkpoint_with(path, value, config, osutil::write_private_durable)
}

fn persist_checkpoint_with(
    path: &Path,
    value: &serde_json::Value,
    config: &HostConfig,
    write: impl FnOnce(&Path, &[u8]) -> std::io::Result<()>,
) -> bool {
    if !valid_checkpoint(value, config) {
        return false;
    }
    if let Some(previous) = read_checkpoint(path, config) {
        // Even identical retries must finish durability: a prior rename may
        // have succeeded while its directory sync failed.
        let before = previous["workspace"]["revision"].as_u64().unwrap();
        if previous != *value && value["workspace"]["revision"].as_u64() != before.checked_add(1) {
            return false;
        }
    }
    let bytes = value.to_string();
    if bytes.len() as u64 > MAX_CHECKPOINT_BYTES {
        return false;
    }
    let saved = write(path, bytes.as_bytes()).is_ok();
    if !saved {
        // write_private's process-scoped temporary file can remain after an I/O
        // failure. Remove only this checkpoint writer's own temporary path.
        let _ = std::fs::remove_file(path.with_extension(format!("{}.tmp", std::process::id())));
    }
    saved
}

/// Install only in the owned appliance, before its post-recovery app load.
/// Runtime binding events retain execution context/session IDs; the handler
/// verifies the top-level owned presentation context before accepting content.
pub fn install(page: &super::cdp::CdpSession, config: &HostConfig) -> Result<(), Error> {
    use serde_json::{json, Value};
    let Some(file) = checkpoint_path(config)? else {
        return Ok(());
    };
    let binding = format!(
        "__canvasRecovery{}",
        protocol::random_capability()
            .replace('-', "")
            .replace('_', "")
    );
    let nonce = protocol::random_capability();
    let receiver =
        page.client()
            .subscribe_scoped_binding(&binding, 2 * MAX_CHECKPOINT_BYTES + 8192, true);
    page.send("Runtime.enable", json!({}))?;
    page.send("Runtime.addBinding", json!({"name":binding}))?;
    let source = format!(
        r#"(() => {{
        if (window !== top || location.href !== {presentation}) return;
        const pending = new Map();
        let tabID;
        try {{ tabID=localStorage.getItem('nova.appliance.nova.tab'); }} catch {{}}
        tabID ||= crypto.randomUUID();
        window.__novaRecoveryCheckpointStatus = 'loading';
        window.__novaRecoveryAck = (id, ok, value) => {{ const p=pending.get(id); if(!p)return; pending.delete(id);clearTimeout(p.timer);ok?p.resolve(value):p.reject(Object.assign(Error('Approved canvas checkpoint could not save.'),{{code:value?.code || 'recovery_checkpoint_failed'}})); }};
        const request = (type,workspace) => new Promise((resolve,reject) => {{
            if(type==='commit'){{try{{tabID=localStorage.getItem('nova.appliance.nova.tab')||tabID;}}catch{{}}}}
            const id=crypto.randomUUID();
            const timer=setTimeout(()=>{{pending.delete(id);reject(Object.assign(Error('Checkpoint outcome is unknown. Reload before another update.'),{{code:'recovery_unknown_outcome'}}));}},8000);
            pending.set(id,{{resolve,reject,timer}});
            const payload=JSON.stringify({{id,type,nonce:{nonce},tabID,workspace}});
            if(new TextEncoder().encode(payload).byteLength > 10*1024*1024){{clearTimeout(timer);pending.delete(id);reject(Object.assign(Error('Approved canvas checkpoint is too large.'),{{code:'recovery_checkpoint_failed'}}));return;}}
            try {{ window[{binding}](payload); }} catch {{ clearTimeout(timer);pending.delete(id);reject(Object.assign(Error('Checkpoint outcome is unknown.'),{{code:'recovery_unknown_outcome'}})); }}
        }});
        window.__novaRecoveryReady = request('load').then(value => {{
            window.__novaRecoveryCheckpointStatus=value.status;
            const checkpoint=value.checkpoint;
            if(checkpoint) {{
                tabID=checkpoint.tabID;
                window.__novaRecoveryWorkspace=checkpoint.workspace;
                try {{
                    localStorage.setItem('nova.appliance.nova.tab',tabID);
                    localStorage.setItem('nova.canvas.v2.'+tabID,JSON.stringify(checkpoint.workspace));
                }} catch {{}}
            }}
        }}).catch(error => {{ window.__novaRecoveryCheckpointStatus='unavailable';throw error; }});
        // Attach a rejection observer even when an older hosted app has no consumer.
        window.__novaRecoveryReady.catch(()=>{{}});
        window.__novaRecoveryCommit = async workspace => {{ await window.__novaRecoveryReady; return request('commit',workspace); }};
        addEventListener('pagehide',()=>{{for(const p of pending.values()){{clearTimeout(p.timer);p.reject(Object.assign(Error('Checkpoint outcome is unknown.'),{{code:'recovery_unknown_outcome'}}));}}pending.clear();}},{{once:true}});
    }})()"#,
        presentation = json!(config.url),
        nonce = json!(nonce),
        binding = json!(binding)
    );
    page.send(
        "Page.addScriptToEvaluateOnNewDocument",
        json!({"source":source}),
    )?;
    let owner = super::cdp::CdpSession::new(page.client(), page.session());
    let presentation = config.url.clone();
    let config = config.clone();
    std::thread::spawn(move || {
        while let Ok(event) = receiver.recv() {
            if event["sessionId"].as_str() != owner.session().as_deref() {
                continue;
            }
            let Some(context) = event["executionContextId"].as_i64() else {
                continue;
            };
            let Some(raw) = event["payload"]
                .as_str()
                .filter(|s| s.len() as u64 <= MAX_CHECKPOINT_BYTES)
            else {
                continue;
            };
            let Ok(request) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            if request["nonce"] != nonce {
                continue;
            }
            let Some(id) = request["id"].as_str().filter(|s| {
                s.len() <= 80 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }) else {
                continue;
            };
            let scope = format!(
                "() => window === top && location.href === {}",
                json!(config.url)
            );
            if owner.evaluate_in_context(&scope, context).ok() != Some(json!(true)) {
                continue;
            }
            if request["type"] == "load" {
                let checkpoint = read_checkpoint(&file, &config);
                let status = if checkpoint.is_some() {
                    "restored"
                } else if file.exists() {
                    "unavailable"
                } else {
                    "empty"
                };
                let value = json!({"checkpoint":checkpoint,"status":status});
                let ack = format!(
                    "() => window.__novaRecoveryAck?.({}, true, {})",
                    json!(id),
                    value
                );
                let _ = owner.evaluate_in_context(&ack, context);
                continue;
            }
            if request["type"] != "commit" {
                continue;
            }
            let checkpoint = json!({"version":1,"sessionID":config.session_id,"presentation":config.url,"tabID":request["tabID"],"workspace":request["workspace"]});
            let ok = persist_checkpoint(&file, &checkpoint, &config);
            // Failure may follow a successful rename and failed directory sync.
            // Freeze browser writes until reload rather than claiming no write.
            // Never log source, state, callback arguments or credentials.
            let ack = format!(
                "() => window.__novaRecoveryAck?.({}, {}, {{code:'recovery_unknown_outcome'}})",
                json!(id),
                ok
            );
            let _ = owner.evaluate_in_context(&ack, context);
        }
    });
    page.navigate(&presentation)?;
    Ok(())
}

#[cfg(test)]
mod checkpoint_tests {
    use super::*;
    use serde_json::json;
    fn config() -> HostConfig {
        HostConfig {
            session_id: "test".into(),
            url: protocol::PRODUCT_PRESENTATION_URL.into(),
            mode: "headless".into(),
            chrome: "unused".into(),
        }
    }
    fn checkpoint() -> serde_json::Value {
        json!({"version":1,"sessionID":"test","presentation":protocol::PRODUCT_PRESENTATION_URL,"tabID":"11111111-1111-4111-8111-111111111111","workspace":{"version":2,"revision":4,"savedAt":1234,"focusedID":"22222222-2222-4222-8222-222222222222","components":[{"id":"22222222-2222-4222-8222-222222222222","title":"Approved","format":"html","source":"<p>approved</p>","state":{"day":2},"stateRevision":1,"data":{},"version":1}]}})
    }
    #[test]
    fn atomic_ack_checkpoint_round_trips_and_fences_scope_versions_and_duplicates() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("approved.json");
        let config = config();
        let original = checkpoint();
        assert!(persist_checkpoint(&file, &original, &config));
        assert_eq!(read_checkpoint(&file, &config), Some(original.clone()));
        assert!(
            persist_checkpoint(&file, &original, &config),
            "identical acknowledgement is idempotent"
        );
        let mut changed = original.clone();
        changed["workspace"]["components"][0]["title"] = json!("different");
        assert!(
            !persist_checkpoint(&file, &changed, &config),
            "changed same revision cannot replace approved snapshot"
        );
        changed["workspace"]["revision"] = json!(3);
        assert!(!persist_checkpoint(&file, &changed, &config));
        changed["workspace"]["revision"] = json!(5);
        assert!(persist_checkpoint(&file, &changed, &config));
        let mut other = config.clone();
        other.session_id = "other".into();
        assert!(read_checkpoint(&file, &other).is_none());
        other = config.clone();
        other.url = protocol::LEGACY_PRESENTATION_URL.into();
        assert!(read_checkpoint(&file, &other).is_none());
    }
    #[test]
    fn unicode_fields_match_web_utf16_limits_and_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("approved.json");
        let mut approved = checkpoint();
        let component = &mut approved["workspace"]["components"][0];
        component["title"] = json!("😀".repeat(50));
        component["source"] = json!("é".repeat(240000));
        // JSON.stringify({text: ...}).length includes 11 syntax units.
        component["data"] = json!({"text":"é".repeat(31989)});
        component["state"] = json!({"text":"😀".repeat(15994) + "é"});
        assert!(persist_checkpoint(&file, &approved, &config()));
        assert_eq!(read_checkpoint(&file, &config()), Some(approved.clone()));
        for (field, value) in [
            ("title", json!("😀".repeat(50) + "é")),
            ("source", json!("é".repeat(240001))),
            ("data", json!({"text":"é".repeat(31990)})),
            ("state", json!({"text":"😀".repeat(15995)})),
        ] {
            let mut invalid = approved.clone();
            invalid["workspace"]["components"][0][field] = value;
            assert!(!valid_workspace(&invalid["workspace"]), "{field} limit");
        }
        let mut slotted = checkpoint();
        let slot = json!({"id":"33333333-3333-4333-8333-333333333333","title":"Slot","format":"html","source":"😀".repeat(32000),"data":{},"version":1});
        slotted["workspace"]["components"][0]["slots"] = json!({"chart":slot});
        assert!(valid_workspace(&slotted["workspace"]));
        slotted["workspace"]["components"][0]["slots"]["chart"]["source"] =
            json!("😀".repeat(32000) + "é");
        assert!(!valid_workspace(&slotted["workspace"]));
    }
    #[test]
    fn failed_atomic_write_keeps_approved_state_and_allows_retry() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("approved.json");
        let config = config();
        let original = checkpoint();
        assert!(persist_checkpoint(&file, &original, &config));
        let mut next = original.clone();
        next["workspace"]["revision"] = json!(5);
        let partial = file.with_extension(format!("{}.tmp", std::process::id()));
        std::fs::write(&partial, b"interrupted write").unwrap();
        assert!(!persist_checkpoint(&file, &next, &config));
        assert_eq!(read_checkpoint(&file, &config), Some(original));
        assert!(!partial.exists());
        assert!(persist_checkpoint(&file, &next, &config));
    }
    #[test]
    fn failed_publication_barrier_is_not_acknowledged_and_identical_retry_syncs() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("approved.json");
        let config = config();
        let approved = checkpoint();
        // Model OS failure after replacement but before the durability barrier.
        // The new revision is visible, but must not be positively acknowledged.
        assert!(!persist_checkpoint_with(
            &file,
            &approved,
            &config,
            |path, bytes| {
                osutil::write_private(path, bytes)?;
                Err(std::io::Error::other("injected directory sync failure"))
            }
        ));
        assert_eq!(read_checkpoint(&file, &config), Some(approved.clone()));
        let retried = std::cell::Cell::new(false);
        assert!(persist_checkpoint_with(
            &file,
            &approved,
            &config,
            |path, bytes| {
                retried.set(true);
                osutil::write_private_durable(path, bytes)
            }
        ));
        assert!(retried.get(), "identical retry must not skip durability");
        let mut conflicting = approved.clone();
        conflicting["workspace"]["components"][0]["title"] = json!("conflict");
        assert!(!persist_checkpoint_with(
            &file,
            &conflicting,
            &config,
            |_, _| { panic!("same-revision conflict must never reach publication") }
        ));
    }

    #[test]
    fn malformed_incompatible_and_draft_payloads_do_not_replace_last_approved() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("approved.json");
        let config = config();
        let original = checkpoint();
        assert!(persist_checkpoint(&file, &original, &config));
        for (path, value) in [
            ("version", json!(99)),
            ("workspace", json!({"version":99})),
            ("tabID", json!("../escape")),
        ] {
            let mut bad = original.clone();
            bad[path] = value;
            assert!(!persist_checkpoint(&file, &bad, &config));
        }
        let mut bad = original.clone();
        bad["workspace"]["draft"] = json!({"source":"unapproved"});
        assert!(!persist_checkpoint(&file, &bad, &config));
        assert_eq!(read_checkpoint(&file, &config), Some(original));
        std::fs::write(&file, b"{broken").unwrap();
        assert!(read_checkpoint(&file, &config).is_none());
    }
}
