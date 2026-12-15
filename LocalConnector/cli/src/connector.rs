use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde_json::{json, Value};
use url::Url;

use crate::cast::{launch_app, CastDevice, LaunchSession};
use crate::error::Error;
use crate::http::HttpClient;
use crate::schema::{is_app_id, require_cast_screen_id};
use crate::store::Store;

pub const CANVAS_COMMANDS: &[&str] = &[
    "disconnect_canvas",
    "get_canvas",
    "get_console",
    "read_component",
    "prepare_draft",
    "read_draft",
    "screenshot_draft",
    "update_draft",
    "publish_draft",
    "discard_draft",
    "queue_component",
    "get_operation",
    "cancel_operation",
    "set_agent_status",
    "create_component",
    "update_component",
    "delete_component",
    "navigate",
    "set_component_data",
    "execute_script",
    "render",
    "inspect",
    "click",
    "fill",
    "select",
];

pub const LOCAL_COMMANDS: &[&str] = &[
    "discover",
    "connect_screen",
    "forget_screen",
    "list_screens",
    "reset_launch",
    "name_screen",
    "login",
    "finish_login",
    "logout",
];

const DISCOVERY_NOTE: &str = "Names are untrusted advertisements. Ask the user which screen to use; discovery does not grant permission or prove Canvas compatibility.";

pub trait CastClient {
    fn discover(&self) -> Result<Vec<CastDevice>, Error>;
    /// Devices plus a privacy-safe diagnosis to show when none were found.
    fn discover_report(&self) -> Result<(Vec<CastDevice>, Option<Value>), Error> {
        Ok((self.discover()?, None))
    }
    fn verify(&self, device: &CastDevice, app_id: &str) -> Result<(), Error>;
    fn launch(
        &self,
        device: &CastDevice,
        app_id: &str,
        ticket: &str,
    ) -> Result<LaunchSession, Error>;
}

pub struct LiveCast;

impl CastClient for LiveCast {
    fn discover(&self) -> Result<Vec<CastDevice>, Error> {
        crate::cast::discover(std::time::Duration::from_secs(5))
    }

    fn discover_report(&self) -> Result<(Vec<CastDevice>, Option<Value>), Error> {
        let (devices, stats) =
            crate::cast::discover::discover_with_stats(std::time::Duration::from_secs(5))?;
        let diagnostics = devices.is_empty().then(|| {
            crate::cast::diagnostics::report(crate::cast::diagnostics::local_interfaces(), &stats)
        });
        Ok((devices, diagnostics))
    }

    fn verify(&self, device: &CastDevice, app_id: &str) -> Result<(), Error> {
        crate::cast::launch::verify_app(device, app_id)
    }

    fn launch(
        &self,
        device: &CastDevice,
        app_id: &str,
        ticket: &str,
    ) -> Result<LaunchSession, Error> {
        launch_app(device, app_id, ticket)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn new_claim_key() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub struct Connector<'a, H, C> {
    pub store: &'a mut Store,
    pub origin: String,
    pub http: H,
    pub cast: C,
    pub now_ms: fn() -> u64,
    pub claim_key: fn() -> String,
    pub watched_sessions: std::collections::BTreeSet<String>,
}

impl<'a, H: HttpClient, C: CastClient> Connector<'a, H, C> {
    pub fn new(store: &'a mut Store, origin: &str, http: H, cast: C) -> Result<Self, Error> {
        let origin = Url::parse(origin)
            .map_err(|_| Error::message("Use HTTPS for Canvas."))?
            .origin()
            .ascii_serialization();
        if !(origin.starts_with("https://")
            || origin
                .strip_prefix("http://127.0.0.1:")
                .is_some_and(|port| port.chars().all(|c| c.is_ascii_digit())))
        {
            return Err(Error::message("Use HTTPS for Canvas."));
        }
        if let Some(existing) = store.value.get("origin").and_then(Value::as_str) {
            if existing != origin {
                return Err(Error::message(
                    "Use a separate state directory for each Canvas origin.",
                ));
            }
        }
        store.value["origin"] = json!(origin);
        Ok(Self {
            store,
            origin,
            http,
            cast,
            now_ms,
            claim_key: new_claim_key,
            watched_sessions: Default::default(),
        })
    }

    fn http(&self, path: &str, data: Value, credential: Option<&str>) -> Result<Value, Error> {
        self.http
            .post_json(&format!("{}{path}", self.origin), data, credential)
    }

    pub fn discover(&mut self) -> Result<Value, Error> {
        let (devices, diagnostics) = self.cast.discover_report()?;
        self.store.value["discovery"] = json!({
            "at": (self.now_ms)(),
            "devices": devices,
        });
        self.store.save()?;
        let mut value = json!({
            "devices": devices.iter().map(|d| json!({
                "id": d.id,
                "name": d.name,
                "model": d.model,
                "screen": d.screen,
                "kind": "cast",
            })).collect::<Vec<_>>(),
            "note": DISCOVERY_NOTE,
            "platformNote": crate::host::ipc::discovery_note(crate::host::chrome_find::current_os()),
            "addressPinSupported": crate::host::ipc::cast_address_pin_supported(),
        });
        if let Some(diagnostics) = diagnostics {
            value["diagnostics"] = diagnostics;
        }
        Ok(value)
    }

    pub fn list(&self) -> Value {
        let screens = self
            .store
            .screens()
            .iter()
            .map(|(id, s)| {
                let bound = s.get("hostBinding").is_some();
                let mut value = json!({
                    "id": id,
                    "name": s.get("name"),
                    "credentialSaved": bound || s.get("token").and_then(Value::as_str).is_some(),
                    "status": if s.get("unknownLaunch").and_then(Value::as_bool) == Some(true) {
                        "unknown_launch"
                    } else if bound { "host_bound_unverified" }
                    else if s.get("token").and_then(Value::as_str).is_some() { "saved_unverified" }
                    else { "claim_pending" }
                });
                if bound {
                    for key in ["sessionID", "hostGeneration", "canvasID"] {
                        value[key] = s["hostBinding"][key].clone();
                    }
                }
                value
            })
            .collect::<Vec<_>>();
        json!({ "screens": screens })
    }

    pub fn reset(&mut self, id: &str, confirmed: bool) -> Result<Value, Error> {
        let unknown = self
            .store
            .value
            .get("screens")
            .and_then(|s| s.get(id))
            .and_then(|s| s.get("unknownLaunch"))
            .and_then(Value::as_bool)
            == Some(true);
        if !confirmed || !unknown {
            return Err(Error::message(
                "Only an explicitly confirmed unknown launch can be reset.",
            ));
        }
        self.store.screens_mut()?.remove(id);
        self.store.save()?;
        Ok(json!({ "reset": true }))
    }

    pub fn forget(&mut self, id: &str, confirmed: bool) -> Result<Value, Error> {
        if !confirmed {
            return Err(Error::message(
                "Confirm forgetting this saved screen with confirmed:true.",
            ));
        }
        let removed = self.store.screens_mut()?.remove(id);
        if let Err(error) = self.store.save() {
            if let Some(screen) = removed {
                self.store.screens_mut()?.insert(id.to_string(), screen);
            }
            return Err(error);
        }
        if let Some(session) = removed
            .as_ref()
            .and_then(|s| s["hostBinding"]["sessionID"].as_str())
        {
            // Forgetting a host grant must not let the next MCP tick rebind it.
            // This only detaches supervision; it never stops host or playback.
            self.watched_sessions.remove(session);
        }
        Ok(json!({"screenID": id, "forgotten": removed.is_some()}))
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Result<Value, Error> {
        let screens = self.store.screens();
        let screen = screens
            .get(id)
            .ok_or_else(|| Error::message("Connect this screen before naming it."))?;
        if screen.get("token").and_then(Value::as_str).is_none() {
            return Err(Error::message("Connect this screen before naming it."));
        }
        let label = name.trim();
        if label.is_empty() || label.len() > 100 || label.chars().any(|c| c.is_control()) {
            return Err(Error::message(
                "Use a screen name of 1–100 printable characters.",
            ));
        }
        let lower = label.to_lowercase();
        if screens.iter().any(|(other_id, other)| {
            other_id != id
                && other
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|n| n.to_lowercase() == lower)
        }) {
            return Err(Error::message(
                "That screen name is already used. Choose a distinct name.",
            ));
        }
        self.store.screens_mut()?[id]["name"] = json!(label);
        self.store.save()?;
        Ok(json!({ "screenID": id, "name": label }))
    }

    pub fn login(&mut self) -> Result<Value, Error> {
        let pending = self.http("/control/local/start", json!({}), None)?;
        self.store.value["pendingLogin"] = pending.clone();
        self.store.save()?;
        Ok(json!({
            "approvalURL": pending.get("approvalURL"),
            "expiresAt": pending.get("expiresAt"),
            "instruction": "Ask the user to open and approve this one-time link. Then call finish_login. Do not approve on their behalf.",
        }))
    }

    pub fn finish_login(&mut self) -> Result<Value, Error> {
        let pending = self
            .store
            .value
            .get("pendingLogin")
            .cloned()
            .ok_or_else(|| Error::message("Call login first."))?;
        let result = self.http(
            "/control/local/poll",
            json!({
                "id": pending.get("id"),
                "poll": pending.get("poll"),
            }),
            None,
        )?;
        if result.get("status").and_then(Value::as_str) == Some("approved") {
            self.store.value["authorization"] = json!({
                "token": result.get("token"),
                "expiresAt": result.get("expiresAt"),
            });
            if let Some(obj) = self.store.value.as_object_mut() {
                obj.remove("pendingLogin");
            }
            self.store.save()?;
        }
        Ok(json!({
            "status": result.get("status"),
            "expiresAt": result.get("expiresAt"),
        }))
    }

    pub fn logout(&mut self) -> Result<Value, Error> {
        if let Some(token) = self
            .store
            .value
            .get("authorization")
            .and_then(|a| a.get("token"))
            .and_then(Value::as_str)
        {
            let result = self.http("/control/local/revoke", json!({}), Some(token))?;
            let confirmed = result.get("revoked").and_then(Value::as_bool) == Some(true)
                && result.get("ok").and_then(Value::as_bool) != Some(false);
            let already_gone = result.get("ok").and_then(Value::as_bool) == Some(false)
                && result.pointer("/error/code").and_then(Value::as_str) == Some("unauthorized");
            if !confirmed && !already_gone {
                return Err(Error::message(
                    "Canvas did not confirm revocation. Saved authorization and pending login were retained.",
                ));
            }
        }
        if let Some(obj) = self.store.value.as_object_mut() {
            obj.remove("authorization");
            obj.remove("pendingLogin");
        }
        self.store.save()?;
        Ok(json!({
            "revoked": true,
            "note": "Saved canvas grants remain separate. Use disconnect_canvas to revoke each canvas.",
        }))
    }

    pub fn connect(&mut self, id: &str, confirmed: bool) -> Result<Value, Error> {
        require_cast_screen_id(id)?;
        if !confirmed {
            return Err(Error::message(
                "Ask the user to select and approve this screen before launching.",
            ));
        }
        let mut saved = self.store.screens().get(id).cloned();
        if saved.as_ref().is_some_and(|s| s["unknownLaunch"] == true) {
            return Err(Error::message(
                "Previous launch outcome is unknown. Inspect the TV, then explicitly reset_launch before another attempt.",
            ));
        }
        if let Some(token) = saved
            .as_ref()
            .and_then(|s| s.get("token"))
            .and_then(Value::as_str)
        {
            let device = self.receiver_device(id, saved.as_ref().unwrap())?;
            let app_id = saved
                .as_ref()
                .and_then(|s| s["appID"].as_str())
                .unwrap_or("C7FCF205");
            let receiver_ready = self.cast.verify(&device, app_id);
            let canvas = self.http("/control/get_canvas", json!({}), Some(token))?;
            if canvas["ok"] == false {
                // Only an explicitly selected, freshly discovered receiver may
                // replace a rejected grant. Never reuse its expired pair/key.
                self.discovered_device(id)?;
                self.store.screens_mut()?.remove(id);
                self.store.save()?;
                saved = None;
            } else {
                receiver_ready?;
                require_canvas_ready(&canvas)?;
                self.cast.verify(&device, app_id)?;
                return Ok(json!({
                    "screenID": id,
                    "name": saved.as_ref().and_then(|s| s.get("name")).cloned().unwrap_or(Value::Null),
                    "canvas": canvas.get("result"),
                }));
            }
        }
        let mut screen = saved.unwrap_or(json!({}));
        let mut launch_session = None;
        if screen.get("pair").is_none() {
            let device = self.discovered_device(id)?;
            let ticket_body = self.http("/control/local/launch-ticket", json!({}), None)?;
            let app_id = ticket_body
                .get("appID")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !is_app_id(app_id) {
                return Err(Error::message(
                    "Hosted Canvas did not return a Cast receiver app ID. This deployment cannot launch the TV.",
                ));
            }
            let ticket = ticket_body
                .get("ticket")
                .and_then(Value::as_str)
                .unwrap_or("");
            let name = device.name.clone();
            self.store
                .screens_mut()?
                .insert(id.to_string(), json!({"name": name, "unknownLaunch": true}));
            self.store.save()?;
            let session = self.cast.launch(&device, app_id, ticket)?;
            let link = session.pair.link.clone();
            self.validate_pair_link(&link)?;
            screen = json!({
                "name": name,
                "pair": link,
                "claimKey": (self.claim_key)(),
                "device": device,
                "appID": app_id,
            });
            self.store
                .screens_mut()?
                .insert(id.to_string(), screen.clone());
            self.store.save()?;
            self.claim(&mut screen)?;
            launch_session = Some(session);
        } else {
            let device = self.receiver_device(id, &screen)?;
            self.cast
                .verify(&device, screen["appID"].as_str().unwrap_or("C7FCF205"))?;
            self.claim(&mut screen)?;
        }
        let token = screen
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::message("Canvas did not acknowledge readiness."))?;
        let canvas = self.http("/control/get_canvas", json!({}), Some(token))?;
        require_canvas_ready(&canvas)?;
        if let Some(session) = launch_session.as_mut() {
            session.verify_ready()?;
        } else {
            let device = self.receiver_device(id, &screen)?;
            self.cast
                .verify(&device, screen["appID"].as_str().unwrap_or("C7FCF205"))?;
        }
        self.store
            .screens_mut()?
            .insert(id.to_string(), screen.clone());
        self.store.save()?;
        Ok(json!({
            "screenID": id,
            "name": screen.get("name"),
            "canvas": canvas.get("result"),
        }))
    }

    fn discovered_device(&self, id: &str) -> Result<CastDevice, Error> {
        let discovery = self.store.value.get("discovery");
        let at = discovery.and_then(|d| d["at"].as_u64());
        if at.is_none_or(|at| (self.now_ms)().saturating_sub(at) > 60_000) {
            return Err(Error::message(
                "Discovery expired. Discover again and confirm the same screen.",
            ));
        }
        let device = discovery
            .and_then(|d| d["devices"].as_array())
            .and_then(|devices| devices.iter().find(|d| d["id"].as_str() == Some(id)))
            .ok_or_else(|| Error::message("Select an ID from discovery."))?;
        if device["screen"] != true {
            return Err(Error::message(
                "Device display capability is unknown; verify compatibility before launch.",
            ));
        }
        serde_json::from_value(device.clone())
            .map_err(|_| Error::message("Select an ID from discovery."))
    }

    fn receiver_device(&self, id: &str, screen: &Value) -> Result<CastDevice, Error> {
        let device = (|| {
            let discovery = self.store.value.get("discovery")?;
            let at = discovery["at"].as_u64()?;
            if (self.now_ms)().saturating_sub(at) > 60_000 { return None; }
            discovery["devices"].as_array()?.iter().find(|device| device["id"].as_str() == Some(id))
        })().or_else(|| screen.get("device")).cloned().ok_or_else(|| Error::cast("device_unreachable", "Saved screen unavailable for receiver verification. Rediscover the same selected screen; a saved cloud canvas does not confirm that Canvas is running."))?;
        let device: CastDevice = serde_json::from_value(device).map_err(|_| {
            Error::cast(
                "invalid_endpoint",
                "Rediscover the same selected screen before reconnecting.",
            )
        })?;
        if device.id != id {
            return Err(Error::cast("invalid_endpoint", "Saved receiver identity does not match this screen. Rediscover the same selected screen."));
        }
        Ok(device)
    }

    fn validate_pair_link(&self, link: &str) -> Result<(), Error> {
        let url = Url::parse(link)?;
        let origin = url.origin().ascii_serialization();
        if origin != self.origin
            || url.path() != "/agent"
            || !url.fragment().is_some_and(|f| {
                let len = f.len();
                (32..=64).contains(&len)
                    && f.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
        {
            return Err(Error::message("Receiver returned an invalid pairing link."));
        }
        Ok(())
    }

    fn claim(&mut self, screen: &mut Value) -> Result<(), Error> {
        let pair = screen
            .get("pair")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::message("Receiver returned an invalid pairing link."))?;
        let claim_key = screen
            .get("claimKey")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                Error::message("Claim failed. Preserve the saved claim key and inspect the screen.")
            })?;
        let url = Url::parse(pair)?;
        let code = url.fragment().unwrap_or_default();
        let result = self.http(
            "/control/claim_canvas",
            json!({"code": code, "claimKey": claim_key}),
            None,
        )?;
        if result.get("ok") != Some(&json!(true)) {
            return Err(Error::message(
                "Claim failed. Preserve the saved claim key and inspect the screen.",
            ));
        }
        let token = result
            .pointer("/result/controlToken")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                Error::message("Claim failed. Preserve the saved claim key and inspect the screen.")
            })?;
        screen["token"] = json!(token);
        Ok(())
    }

    pub fn command(&mut self, id: &str, name: &str, args: Value) -> Result<Value, Error> {
        self.command_with_ensure(id, name, args, crate::streaming::ensure_device)
    }

    fn command_with_ensure(
        &mut self,
        id: &str,
        name: &str,
        mut args: Value,
        ensure: impl FnOnce(&mut Store, &str, &str) -> Result<Value, Error>,
    ) -> Result<Value, Error> {
        if !CANVAS_COMMANDS.contains(&name) {
            return Err(Error::message("Unsupported canvas command."));
        }
        let authorizes_playback = matches!(
            name,
            "render" | "publish_draft" | "create_component" | "update_component" | "prepare_draft"
        );
        if authorizes_playback
            && crate::schema::is_cast_screen_id(id)
            && self
                .store
                .screens()
                .get(id)
                .and_then(|s| s.get("token"))
                .and_then(Value::as_str)
                .is_none()
        {
            ensure(self.store, &self.origin, id)?;
        }
        if let Some(obj) = args.as_object_mut() {
            obj.remove("screenID");
        }
        if let Some(binding) = self
            .store
            .screens()
            .get(id)
            .and_then(|s| s.get("hostBinding"))
            .cloned()
        {
            let session = binding["sessionID"]
                .as_str()
                .ok_or_else(|| Error::message("wrong_host_binding"))?
                .to_owned();
            let run = |store: &Store, mut b: Value| {
                b["command"] = json!("canvas");
                b["name"] = json!(name);
                b["args"] = args.clone();
                crate::seat::request(store.path.parent().unwrap(), &session, b)
            };
            let result = match run(self.store, binding) {
                Ok(v) => v,
                Err(e)
                    if authorizes_playback
                        && [
                            "wrong_host_binding",
                            "stale_host_generation",
                            "host_canvas_unbound",
                            "host_not_ready",
                        ]
                        .contains(&e.to_string().as_str()) =>
                {
                    // Only explicit pre-execution rejection permits one retry.
                    // Transport loss on mutations stays unknown_outcome.
                    let recovered = crate::streaming::reconcile(self.store, &session, None)?;
                    if recovered["ok"] == false {
                        return Err(e);
                    }
                    let fresh = self.store.value["screens"][id]["hostBinding"].clone();
                    if fresh.is_null() {
                        return Err(e);
                    }
                    run(self.store, fresh)?
                }
                Err(e) if authorizes_playback && e.to_string() == "unknown_outcome" => {
                    validate_render_outcome(&json!({"error":"unknown_outcome"}))?;
                    unreachable!("unknown outcome always fails validation")
                }
                Err(e) => return Err(e),
            };
            if authorizes_playback {
                validate_render_outcome(&result)?;
                self.watched_sessions.insert(session);
            }
            if name == "disconnect_canvas" && result["ok"] == true {
                self.store.screens_mut()?.remove(id);
                self.store.save()?;
            }
            return Ok(result);
        }
        let token = self
            .store
            .screens()
            .get(id)
            .and_then(|s| s.get("token"))
            .and_then(Value::as_str)
            .ok_or_else(|| Error::message("Screen has not been connected."))?
            .to_string();
        if let Some(obj) = args.as_object_mut() {
            obj.remove("screenID");
        }
        let result = self.http(&format!("/control/{name}"), args, Some(&token))?;
        if authorizes_playback {
            validate_render_outcome(&result)?;
        }
        if name == "disconnect_canvas" && result.get("ok") == Some(&json!(true)) {
            self.store.screens_mut()?.remove(id);
            self.store.save()?;
        }
        Ok(result)
    }
}

fn require_canvas_ready(canvas: &Value) -> Result<(), Error> {
    if canvas["ok"] != true || canvas["result"]["revision"].as_u64().is_none() {
        return Err(Error::cast("canvas_not_ready", "The receiver canvas did not acknowledge readiness. Preserve the same screen grant and inspect get_canvas when it returns; do not launch a replacement automatically."));
    }
    Ok(())
}

/// Unknown execution and explicit zero-frame evidence cannot establish paint.
pub(crate) fn validate_render_outcome(value: &Value) -> Result<(), Error> {
    const ENVELOPES: &[&str] = &[
        "result",
        "outcome",
        "host",
        "sink",
        "receipt",
        "error",
        "diagnostics",
        "capture",
    ];
    fn contains_unknown(value: &Value) -> bool {
        value.as_str() == Some("unknown_outcome")
            || ["code", "status", "state", "outcome", "error"]
                .iter()
                .any(|key| value.get(*key).and_then(Value::as_str) == Some("unknown_outcome"))
            || ENVELOPES
                .iter()
                .any(|key| value.get(*key).is_some_and(contains_unknown))
    }
    fn zero_frames(value: &Value) -> bool {
        value["zeroFrames"] == true
            || [
                "videoCaptured",
                "videoFrames",
                "framesCaptured",
                "framesRendered",
            ]
            .iter()
            .any(|key| value.get(*key).and_then(Value::as_u64) == Some(0))
            || ENVELOPES
                .iter()
                .any(|key| value.get(*key).is_some_and(zero_frames))
    }
    if contains_unknown(value) {
        return Err(Error::detailed("Render outcome is unknown. Inspect the same canvas when it returns; do not replay the mutation with a new operationID.", json!({"code":"unknown_outcome","hint":"Read get_canvas/get_operation before deciding whether to retry."})));
    }
    if value["ok"] == true && zero_frames(value) {
        return Err(Error::detailed("Render produced zero video frames; visible output is not confirmed. Inspect host_status and receiver readiness on the same screen.", json!({"code":"zero_frames","hint":"Check host_status capture counters and failure reason before retrying."})));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::HttpClient;
    use crate::store::Store;
    use serde_json::json;
    use std::cell::RefCell;
    use std::sync::Mutex;
    use tempfile::tempdir;

    type Handler = dyn Fn(&str, &Value, Option<&str>) -> Result<Value, Error> + Send;
    struct MockHttp {
        calls: Mutex<Vec<(String, Value, Option<String>)>>,
        handler: Box<Handler>,
    }

    impl HttpClient for MockHttp {
        fn post_json(&self, url: &str, body: Value, bearer: Option<&str>) -> Result<Value, Error> {
            self.calls.lock().unwrap().push((
                url.to_string(),
                body.clone(),
                bearer.map(str::to_string),
            ));
            (self.handler)(url, &body, bearer)
        }
    }

    struct MockCast {
        devices: Vec<CastDevice>,
        launches: RefCell<u32>,
        fail_launch: bool,
        pair: String,
    }

    impl CastClient for MockCast {
        fn discover(&self) -> Result<Vec<CastDevice>, Error> {
            Ok(self.devices.clone())
        }
        fn verify(&self, _device: &CastDevice, _app_id: &str) -> Result<(), Error> {
            if self.fail_launch {
                Err(Error::cast(
                    "receiver_not_launched",
                    "Canvas is absent; inspect the same TV before retrying.",
                ))
            } else {
                Ok(())
            }
        }
        fn launch(
            &self,
            _device: &CastDevice,
            _app_id: &str,
            _ticket: &str,
        ) -> Result<LaunchSession, Error> {
            *self.launches.borrow_mut() += 1;
            if self.fail_launch {
                return Err(Error::message("lost connection"));
            }
            Ok(LaunchSession::mock(self.pair.clone()))
        }
    }

    fn device(id: &str) -> CastDevice {
        CastDevice {
            id: id.into(),
            name: "TV".into(),
            model: "Chromecast Ultra".into(),
            host: "192.168.1.9".into(),
            port: 8009,
            kind: "cast".into(),
            screen: true,
        }
    }

    fn check_logout(response: Result<Value, Error>, has_token: bool, succeeds: bool) {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        if has_token {
            store.value["authorization"] = json!({"token":"saved-grant","expiresAt":123});
        }
        store.value["pendingLogin"] = json!({"id":"pending","poll":"saved-poll"});
        let response = Mutex::new(Some(response));
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(move |url, body, bearer| {
                assert_eq!(url, "https://nova.ardabot.ai/control/local/revoke");
                assert_eq!(body, &json!({}));
                assert_eq!(bearer, Some("saved-grant"));
                response.lock().unwrap().take().unwrap()
            }),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        c.store.save().unwrap();
        let before = c.store.value.clone();
        let result = c.logout();
        assert_eq!(c.http.calls.lock().unwrap().len(), usize::from(has_token));
        if succeeds {
            assert_eq!(result.unwrap()["revoked"], true);
            assert!(c.store.value.get("authorization").is_none());
            assert!(c.store.value.get("pendingLogin").is_none());
        } else {
            assert!(result.is_err());
            assert_eq!(c.store.value["authorization"]["token"], "saved-grant");
            assert_eq!(c.store.value, before);
        }
        assert_eq!(Store::open(dir.path()).unwrap().value, c.store.value);
    }

    #[test]
    fn logout_retains_authorization_and_pending_login_on_rate_limit() {
        check_logout(
            Ok(json!({"ok":false,"error":{"code":"rate_limited","message":"Try later."}})),
            true,
            false,
        );
    }

    #[test]
    fn logout_clears_authorization_after_confirmed_revocation() {
        check_logout(Ok(json!({"revoked":true})), true, true);
    }

    #[test]
    fn logout_retains_state_on_unconfirmed_responses_and_http_errors() {
        for response in [
            Ok(json!({"ok":false,"revoked":true})),
            Ok(json!({"ok":true})),
            Ok(json!({"revoked":false})),
            Ok(json!({"revoked":"true"})),
            Ok(json!({"ok":false,"error":{"code":"forbidden"}})),
            Ok(json!({"ok":false,"error":{"code":"internal_error"}})),
            Ok(Value::Null),
            Err(Error::message("Request timed out.")),
            Err(Error::message("Transport failure.")),
            Err(Error::message("Invalid Canvas response.")),
        ] {
            check_logout(response, true, false);
        }
    }

    #[test]
    fn logout_clears_an_explicitly_unauthorized_grant() {
        check_logout(
            Ok(json!({"ok":false,"error":{"code":"unauthorized"}})),
            true,
            true,
        );
    }

    #[test]
    fn logout_without_authorization_clears_pending_login_without_http() {
        check_logout(Err(Error::message("Must not call HTTP.")), false, true);
    }

    #[test]
    fn only_explicit_paint_commands_ensure_cast_playback() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        let mut connector = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            MockHttp {
                calls: Mutex::new(vec![]),
                handler: Box::new(|_, _, _| panic!("unexpected HTTP")),
            },
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        for name in CANVAS_COMMANDS {
            let mut ensured = false;
            let error = connector
                .command_with_ensure(id, name, json!({}), |_, _, target| {
                    assert_eq!(target, id);
                    ensured = true;
                    Err(Error::message("ensure_called"))
                })
                .unwrap_err();
            let paint = [
                "render",
                "publish_draft",
                "create_component",
                "update_component",
                "prepare_draft",
            ]
            .contains(name);
            assert_eq!(ensured, paint, "{name}");
            assert_eq!(
                error.to_string(),
                if paint {
                    "ensure_called"
                } else {
                    "Screen has not been connected."
                }
            );
        }
        assert!(connector.watched_sessions.is_empty());
        assert_eq!(*connector.cast.launches.borrow(), 0);
    }

    #[test]
    fn saved_binding_inspection_and_disconnect_never_recover_playback() {
        use std::io::{BufRead, BufReader, Write};
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        let location = crate::host::protocol::paths_in(dir.path(), "test").unwrap();
        crate::host::protocol::private_directory(&location.dir).unwrap();
        let listener = crate::host::ipc::IpcListener::bind(&location).unwrap();
        let peer = std::thread::spawn(move || {
            for name in ["get_canvas", "disconnect_canvas"] {
                for stale in [false, true] {
                    let mut reader = BufReader::new(listener.accept().unwrap());
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(request["name"], name);
                    let result = if stale {
                        json!({"ok":false,"error":"stale_host_generation"})
                    } else {
                        json!({"ok":true,"result":{"ok":true}})
                    };
                    writeln!(reader.get_mut(), "{result}").unwrap();
                }
            }
        });
        let mut connector = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            MockHttp {
                calls: Mutex::new(vec![]),
                handler: Box::new(|_, _, _| panic!("unexpected HTTP")),
            },
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        for name in ["get_canvas", "disconnect_canvas"] {
            for stale in [false, true] {
                connector.store.value["screens"][id] = json!({"hostBinding":{
                    "sessionID":"test", "hostGeneration":"old", "canvasID":"canvas"
                }});
                let result = connector.command_with_ensure(id, name, json!({}), |_, _, _| {
                    panic!("inspect/disconnect must not ensure playback")
                });
                if stale {
                    assert_eq!(result.unwrap_err().to_string(), "stale_host_generation");
                } else {
                    assert_eq!(result.unwrap()["ok"], true);
                }
                assert!(connector.watched_sessions.is_empty());
                assert!(!dir.path().join("cast-sink").exists());
            }
        }
        peer.join().unwrap();
    }

    #[test]
    fn discovery_hides_addresses_and_connect_requires_confirmation() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-2222-f333-a444-555555555555";
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|_, _, _| Ok(json!({}))),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![device(id)],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        let found = c.discover().unwrap();
        assert!(found["devices"][0].get("host").is_none());
        assert_eq!(found["addressPinSupported"], true);
        assert!(
            found["platformNote"].as_str().unwrap().contains("mDNS")
                || found["platformNote"].as_str().unwrap().contains("pin")
        );
        let err = c.connect(id, false).unwrap_err();
        assert!(err.to_string().contains("select and approve"));
        assert_eq!(*c.cast.launches.borrow(), 0);
    }

    #[test]
    fn launch_claims_and_hides_credentials() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-2222-f333-a444-555555555555";
        store.value["discovery"] = json!({
            "at": 1_000_000,
            "devices": [device(id)],
        });
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|url, _, auth| {
                assert!(!url.ends_with("/start") && !url.ends_with("/poll"));
                if url.ends_with("/launch-ticket") {
                    assert!(auth.is_none());
                    return Ok(json!({"ticket":"ticket","appID":"C7FCF205"}));
                }
                if url.ends_with("claim_canvas") {
                    return Ok(json!({"ok":true,"result":{"controlToken":"secret"}}));
                }
                Ok(json!({"ok":true,"result":{"revision":0}}))
            }),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: "https://nova.ardabot.ai/agent#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
            },
        )
        .unwrap();
        c.now_ms = || 1_000_000;
        c.claim_key = || "claim-key-from-test".into();
        let result = c.connect(id, true).unwrap();
        assert_eq!(result["canvas"]["revision"], 0);
        let text = result.to_string();
        assert!(!text.contains("secret"));
        assert_eq!(c.http.calls.lock().unwrap().len(), 3);
        c.connect(id, true).unwrap();
        assert_eq!(c.http.calls.lock().unwrap().len(), 4);
        assert_eq!(*c.cast.launches.borrow(), 1);
    }

    #[test]
    fn missing_app_id_does_not_mark_unknown_launch() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        store.value["discovery"] = json!({
            "at": 5,
            "devices": [device(id)],
        });
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|_, _, _| Ok(json!({"ticket":"t"}))),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        c.now_ms = || 5;
        let err = c.connect(id, true).unwrap_err();
        assert!(err.to_string().contains("receiver app ID"));
        assert_eq!(*c.cast.launches.borrow(), 0);
        assert!(c.store.screens().get(id).is_none());
    }

    #[test]
    fn unknown_launch_blocks_until_reset() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        store.value["discovery"] = json!({
            "at": 5,
            "devices": [device(id)],
        });
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|_, _, _| Ok(json!({"ticket":"t","appID":"C7FCF205"}))),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: true,
                pair: String::new(),
            },
        )
        .unwrap();
        c.now_ms = || 5;
        assert!(c
            .connect(id, true)
            .unwrap_err()
            .to_string()
            .contains("lost"));
        assert!(c
            .connect(id, true)
            .unwrap_err()
            .to_string()
            .contains("unknown"));
        assert_eq!(*c.cast.launches.borrow(), 1);
        assert!(c.reset(id, false).is_err());
        c.reset(id, true).unwrap();
        assert!(c.store.screens().get(id).is_none());
    }

    #[test]
    fn expired_discovery_does_not_launch() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        store.value["discovery"] = json!({"at": 0, "devices": []});
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|_, _, _| Ok(json!({"ok": false}))),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        c.now_ms = || 70_000;
        assert!(c
            .connect(id, true)
            .unwrap_err()
            .to_string()
            .contains("expired"));
        c.store
            .screens_mut()
            .unwrap()
            .insert(id.into(), json!({"token":"private","name":"TV"}));
        assert!(c
            .connect(id, true)
            .unwrap_err()
            .to_string()
            .contains("unavailable"));
        assert_eq!(*c.cast.launches.borrow(), 0);
    }

    #[test]
    fn render_on_discovery_id_requires_fresh_discovery() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let kitchen = "22222222-3333-9444-a444-555555555555";
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|_, _, _| Ok(json!({"ok": true}))),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        let err = c
            .command(kitchen, "render", json!({"slug": "weather"}))
            .unwrap_err();
        assert!(err.to_string().contains("Discover again"));
        assert!(!err.to_string().contains("Screen has not been connected"));
        assert_eq!(c.http.calls.lock().unwrap().len(), 0);
        assert!(c.store.screens().get(kitchen).is_none());
    }

    #[test]
    fn caf_token_render_skips_streaming_chain() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let kitchen = "22222222-3333-9444-a444-555555555555";
        store.screens_mut().unwrap().insert(
            kitchen.into(),
            json!({"token": "secret", "name": "Kitchen"}),
        );
        store.save().unwrap();
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|url, _, auth| {
                assert!(url.ends_with("/control/render"));
                assert_eq!(auth, Some("secret"));
                Ok(json!({"ok": true, "result": {"receipt": "paint"}}))
            }),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        let result = c
            .command(kitchen, "render", json!({"slug": "weather"}))
            .unwrap();
        assert_eq!(result["result"]["receipt"], "paint");
        assert_eq!(c.http.calls.lock().unwrap().len(), 1);
        assert!(c
            .store
            .screens()
            .get(kitchen)
            .unwrap()
            .get("hostBinding")
            .is_none());
    }
    #[test]
    fn screenshot_draft_returns_hosted_image_and_draft_unavailable() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        store
            .screens_mut()
            .unwrap()
            .insert(id.into(), json!({"token":"private","name":"TV"}));
        let fixture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let draft = "12345678-1234-4234-9234-123456789012";
        let http = MockHttp {
            calls: Mutex::new(vec![]),
            handler: Box::new(|url, body, auth| {
                assert!(url.ends_with("/control/screenshot_draft"));
                assert_eq!(auth, Some("private"));
                assert!(body.get("screenID").is_none());
                if body["draftID"] == "12345678-1234-4234-9234-123456789012" {
                    Ok(
                        json!({"ok":true,"result":{"draftID":"12345678-1234-4234-9234-123456789012","version":1,"image":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="}}),
                    )
                } else {
                    Ok(json!({
                        "ok":false,
                        "error":{
                            "code":"draft_unavailable",
                            "message":"No live draft to screenshot. Draft expired, was discarded, published, or lost on reload. Read get_canvas."
                        }
                    }))
                }
            }),
        };
        let mut c = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            http,
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: false,
                pair: String::new(),
            },
        )
        .unwrap();
        let shot = c
            .command(
                id,
                "screenshot_draft",
                json!({"draftID":draft,"expectedVersion":1}),
            )
            .unwrap();
        assert_eq!(shot["ok"], true);
        assert_eq!(shot["result"]["image"], fixture);
        let missing = c
            .command(
                id,
                "screenshot_draft",
                json!({"draftID":"00000000-0000-4000-8000-000000000001","expectedVersion":1}),
            )
            .unwrap();
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"]["code"], "draft_unavailable");
        assert!(missing["error"]["message"]
            .as_str()
            .unwrap()
            .contains("No live draft to screenshot"));
    }
    struct RepairCast {
        launches: RefCell<Vec<CastDevice>>,
        fail_launch: bool,
    }

    impl CastClient for RepairCast {
        fn discover(&self) -> Result<Vec<CastDevice>, Error> {
            Ok(vec![device("00000000-0000-0000-0000-000000000001")])
        }
        fn verify(&self, _: &CastDevice, _: &str) -> Result<(), Error> {
            Err(Error::cast("receiver_not_launched", "old receiver absent"))
        }
        fn launch(&self, device: &CastDevice, _: &str, _: &str) -> Result<LaunchSession, Error> {
            self.launches.borrow_mut().push(device.clone());
            if self.fail_launch {
                return Err(Error::message("lost connection"));
            }
            Ok(LaunchSession::mock(
                "https://nova.ardabot.ai/agent#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB".into(),
            ))
        }
    }

    #[test]
    fn rejected_saved_grant_repairs_once_after_fresh_discovery_and_confirmation() {
        for (fail_launch, stored_endpoint) in
            [(false, false), (false, true), (true, false), (true, true)]
        {
            let dir = tempdir().unwrap();
            let mut store = Store::open(dir.path()).unwrap();
            let id = "00000000-0000-0000-0000-000000000001";
            let mut old_device = device(id);
            old_device.host = "192.168.1.10".into();
            store.value["screens"][id] = json!({"token":"revoked-token","pair":"old-pair","claimKey":"old-key","device":old_device});
            if !stored_endpoint {
                store.value["screens"][id]
                    .as_object_mut()
                    .unwrap()
                    .remove("device");
            }
            store.value["screens"]["other"] = json!({"token":"other-token"});
            let mut c = Connector::new(
                &mut store,
                "https://nova.ardabot.ai",
                MockHttp {
                    calls: Mutex::new(vec![]),
                    handler: Box::new(move |url, body, bearer| {
                        if bearer == Some("revoked-token") {
                            assert!(url.ends_with("get_canvas"));
                            return Ok(json!({"ok":false,"error":"unauthorized"}));
                        }
                        if url.ends_with("launch-ticket") {
                            return Ok(json!({"appID":"C7FCF205","ticket":"ticket"}));
                        }
                        if url.ends_with("claim_canvas") {
                            assert_eq!(body["code"], "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB");
                            assert_eq!(body["claimKey"], "fresh-key");
                            return Ok(json!({"ok":true,"result":{"controlToken":"fresh-token"}}));
                        }
                        assert_eq!(bearer, Some("fresh-token"));
                        Ok(json!({"ok":true,"result":{"revision":0,"components":[]}}))
                    }),
                },
                RepairCast {
                    launches: RefCell::new(vec![]),
                    fail_launch,
                },
            )
            .unwrap();
            c.now_ms = || 100_000;
            c.claim_key = || "fresh-key".into();
            c.discover().unwrap(); // Fake discovery only; no receiver contact.
            let before = c.store.value.clone();
            assert!(c.connect(id, false).is_err());
            assert_eq!(c.store.value, before);
            assert!(c.http.calls.lock().unwrap().is_empty());
            let result = c.connect(id, true);
            let state = Store::open(dir.path()).unwrap().value;
            assert!(!state.to_string().contains("revoked-token"));
            assert!(!state.to_string().contains("old-pair"));
            assert!(!state.to_string().contains("old-key"));
            assert_eq!(state["screens"]["other"]["token"], "other-token");
            assert_eq!(c.cast.launches.borrow().len(), 1);
            assert_eq!(c.cast.launches.borrow()[0].host, "192.168.1.9");
            if fail_launch {
                assert!(result.is_err());
                assert_eq!(state["screens"][id]["unknownLaunch"], true);
                assert!(c
                    .connect(id, true)
                    .unwrap_err()
                    .to_string()
                    .contains("unknown"));
                assert_eq!(c.cast.launches.borrow().len(), 1);
            } else {
                let result = result.unwrap();
                assert_eq!(result["canvas"]["revision"], 0);
                assert!(!result.to_string().contains("fresh-token"));
                assert_eq!(state["screens"][id]["token"], "fresh-token");
                assert_eq!(state["screens"][id]["claimKey"], "fresh-key");
                assert_eq!(c.http.calls.lock().unwrap().len(), 4);
            }
        }
    }

    #[test]
    fn saved_grant_is_preserved_when_repair_is_not_authorized_or_readiness_is_uncertain() {
        let id = "00000000-0000-0000-0000-000000000001";
        for case in [
            "no_discovery",
            "expired",
            "other_target",
            "no_display",
            "transport",
            "malformed",
            "unknown",
        ] {
            let dir = tempdir().unwrap();
            let mut store = Store::open(dir.path()).unwrap();
            store.value["screens"][id] = json!({"token":"saved-token","device":device(id),"pair":"old-pair","claimKey":"old-key"});
            let mut discovered = device(id);
            if case == "other_target" {
                discovered.id = "00000000-0000-0000-0000-000000000002".into();
            }
            if case == "no_display" {
                discovered.screen = false;
            }
            if case != "no_discovery" {
                store.value["discovery"] = json!({"at":if case == "expired" { 0 } else { 100_000 },"devices":[discovered]});
            }
            if case == "unknown" {
                store.value["screens"][id]["unknownLaunch"] = json!(true);
            }
            store.value["origin"] = json!("https://nova.ardabot.ai");
            store.save().unwrap();
            let before = store.value.clone();
            let mut c = Connector::new(
                &mut store,
                "https://nova.ardabot.ai",
                MockHttp {
                    calls: Mutex::new(vec![]),
                    handler: Box::new(move |url, _, _| {
                        assert!(url.ends_with("get_canvas"));
                        match case {
                            "transport" => Err(Error::message("timeout")),
                            "malformed" => Ok(json!({"ok":true,"result":{}})),
                            _ => Ok(json!({"ok":false,"error":"unauthorized"})),
                        }
                    }),
                },
                MockCast {
                    devices: vec![],
                    launches: RefCell::new(0),
                    fail_launch: false,
                    pair: String::new(),
                },
            )
            .unwrap();
            c.now_ms = || 100_000;
            assert!(c.connect(id, true).is_err(), "{case}");
            assert_eq!(*c.cast.launches.borrow(), 0, "{case}");
            assert_eq!(c.store.value, before, "{case}");
            assert_eq!(Store::open(dir.path()).unwrap().value, before, "{case}");
        }
    }

    #[test]
    fn saved_cloud_canvas_cannot_connect_when_nova_is_absent() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        store.value["screens"][id] = json!({"token":"saved-token","device":device(id),"name":"TV"});
        let mut connector = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            MockHttp {
                calls: Mutex::new(vec![]),
                handler: Box::new(|_, _, _| {
                    Ok(json!({"ok":true,"result":{"revision":0,"components":[]}}))
                }),
            },
            MockCast {
                devices: vec![],
                launches: RefCell::new(0),
                fail_launch: true,
                pair: String::new(),
            },
        )
        .unwrap();
        let before = connector.store.value.clone();
        assert_eq!(
            connector.connect(id, true).unwrap_err().code(),
            Some("receiver_not_launched")
        );
        assert_eq!(connector.http.calls.lock().unwrap().len(), 1);
        assert_eq!(*connector.cast.launches.borrow(), 0);
        assert_eq!(connector.store.value, before);
    }

    #[test]
    fn render_unknown_and_zero_frame_responses_are_errors() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        store.value["screens"][id] = json!({"token":"saved-token"});
        for (response, code) in [
            (
                json!({"ok":true,"result":{"status":"unknown_outcome"}}),
                "unknown_outcome",
            ),
            (
                json!({"ok":false,"error":{"code":"unknown_outcome"}}),
                "unknown_outcome",
            ),
            (
                json!({"ok":true,"result":{"zeroFrames":true}}),
                "zero_frames",
            ),
            (
                json!({"ok":true,"result":{"videoCaptured":0,"audioCaptured":40}}),
                "zero_frames",
            ),
            (
                json!({"ok":true,"result":{"sink":{"videoFrames":0}}}),
                "zero_frames",
            ),
        ] {
            let mut connector = Connector::new(
                &mut store,
                "https://nova.ardabot.ai",
                MockHttp {
                    calls: Mutex::new(vec![]),
                    handler: Box::new(move |_, _, _| Ok(response.clone())),
                },
                MockCast {
                    devices: vec![],
                    launches: RefCell::new(0),
                    fail_launch: false,
                    pair: String::new(),
                },
            )
            .unwrap();
            let error = connector
                .command(id, "render", json!({"slug":"clock"}))
                .unwrap_err()
                .to_json();
            assert_eq!(error["ok"], false);
            assert_eq!(error["code"], code);
            assert!(error["hint"].is_string());
            assert_eq!(connector.http.calls.lock().unwrap().len(), 1);
            assert!(connector.watched_sessions.is_empty());
        }
    }

    #[test]
    fn render_receipts_without_capture_counters_and_component_data_are_preserved() {
        for response in [
            json!({"ok":true,"result":{"receipt":"paint","revision":1}}),
            json!({"ok":true,"result":{"receipt":"saved","data":{"status":"unknown_outcome","videoFrames":0}}}),
            json!({"ok":true,"result":{"videoCaptured":1,"audioCaptured":0}}),
        ] {
            assert!(validate_render_outcome(&response).is_ok());
        }
    }

    #[test]
    fn cloud_ok_without_canvas_state_does_not_confirm_readiness() {
        for response in [
            json!({"ok":true}),
            json!({"ok":true,"result":{}}),
            json!({"ok":false}),
            json!({"ok":true,"result":{"revision":null}}),
        ] {
            assert_eq!(
                require_canvas_ready(&response).unwrap_err().code(),
                Some("canvas_not_ready")
            );
        }
        assert!(
            require_canvas_ready(&json!({"ok":true,"result":{"revision":0,"components":[]}}))
                .is_ok()
        );
    }

    #[test]
    fn saved_connect_rechecks_receiver_after_cloud_readiness() {
        struct ExitingCast(std::cell::Cell<usize>);
        impl CastClient for ExitingCast {
            fn discover(&self) -> Result<Vec<CastDevice>, Error> {
                panic!("unexpected discovery")
            }
            fn launch(&self, _: &CastDevice, _: &str, _: &str) -> Result<LaunchSession, Error> {
                panic!("saved grant must not launch")
            }
            fn verify(&self, _: &CastDevice, _: &str) -> Result<(), Error> {
                self.0.set(self.0.get() + 1);
                if self.0.get() == 1 {
                    Ok(())
                } else {
                    Err(Error::cast(
                        "receiver_not_launched",
                        "Canvas exited during readiness; inspect the same screen.",
                    ))
                }
            }
        }
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        store.value["screens"][id] = json!({"token":"saved-token","device":device(id)});
        let mut connector = Connector::new(
            &mut store,
            "https://nova.ardabot.ai",
            MockHttp {
                calls: Mutex::new(vec![]),
                handler: Box::new(|_, _, _| Ok(json!({"ok":true,"result":{"revision":0}}))),
            },
            ExitingCast(std::cell::Cell::new(0)),
        )
        .unwrap();
        assert_eq!(
            connector.connect(id, true).unwrap_err().code(),
            Some("receiver_not_launched")
        );
        assert_eq!(connector.cast.0.get(), 2);
        assert_eq!(connector.http.calls.lock().unwrap().len(), 1);
    }
}
