use crate::Error;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) const MAX_QUEUED_CAPTURE_BYTES: u64 = 1024 * 1024;
const BINDING_QUEUE_CAP: usize = 8;

pub struct Cdp {
    closed: AtomicBool,
    write: Mutex<File>,
    pending: Mutex<HashMap<u64, Sender<Result<Value, Error>>>>,
    next_id: AtomicU64,
    bindings: Mutex<HashMap<String, BindingSink>>,
    events: Mutex<HashMap<u64, EventTap>>,
}

#[derive(Clone)]
struct BindingSink {
    max_bytes: u64,
    context: bool,
    tx: mpsc::SyncSender<Value>,
    queued: Arc<AtomicU64>,
}

pub struct BindingReceiver {
    rx: Receiver<Value>,
    queued: Arc<AtomicU64>,
}

pub(crate) fn binding_payload_bytes(value: &Value) -> u64 {
    match value {
        Value::String(text) => text.len() as u64,
        other => other.to_string().len() as u64,
    }
}

impl BindingSink {
    fn try_enqueue(&self, payload: Value) -> bool {
        let bytes = binding_payload_bytes(&payload);
        if bytes == 0 || bytes > self.max_bytes {
            return false;
        }
        loop {
            let current = self.queued.load(Ordering::SeqCst);
            let next = current.saturating_add(bytes);
            if next > self.max_bytes {
                return false;
            }
            if self
                .queued
                .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                if self.tx.try_send(payload).is_err() {
                    self.queued.fetch_sub(bytes, Ordering::SeqCst);
                    return false;
                }
                return true;
            }
        }
    }
}

impl BindingReceiver {
    pub fn recv(&self) -> Result<Value, mpsc::RecvError> {
        let value = self.rx.recv()?;
        let bytes = binding_payload_bytes(&value);
        self.queued
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |queued| {
                Some(queued.saturating_sub(bytes))
            })
            .ok();
        Ok(value)
    }

    #[cfg(test)]
    fn queued_bytes(&self) -> u64 {
        self.queued.load(Ordering::SeqCst)
    }
}

struct EventTap {
    target: String,
    sessions: Arc<Mutex<HashSet<String>>>,
    tx: mpsc::SyncSender<Value>,
}
impl EventTap {
    fn accepts(&self, value: &Value) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        if (self.target == "*" && !value["sessionId"].is_string())
            || value["sessionId"]
                .as_str()
                .is_some_and(|id| sessions.contains(id))
        {
            if value["method"] == "Target.attachedToTarget" {
                if let Some(id) = value["params"]["sessionId"].as_str() {
                    sessions.insert(id.to_owned());
                }
            }
            return true;
        }
        value["params"]["targetId"] == self.target
            || value["params"]["targetInfo"]["targetId"] == self.target
    }
}
pub struct PageEvents {
    pub rx: Receiver<Value>,
    owner: std::sync::Weak<Cdp>,
    id: u64,
}
impl Drop for PageEvents {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.upgrade() {
            owner.events.lock().unwrap().remove(&self.id);
        }
    }
}

pub struct CdpSession {
    cdp: Arc<Cdp>,
    session_id: Option<String>,
}

impl Cdp {
    pub fn attach(read: File, write: File) -> Result<Arc<Self>, Error> {
        let cdp = Arc::new(Self {
            closed: AtomicBool::new(false),
            write: Mutex::new(write),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            bindings: Mutex::new(HashMap::new()),
            events: Mutex::new(HashMap::new()),
        });
        let reader = cdp.clone();
        thread::spawn(move || reader.loop_read(read));
        Ok(cdp)
    }

    fn loop_read(&self, mut read: File) {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match read.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
            while let Some(idx) = buf.iter().position(|b| *b == 0) {
                if let Ok(value) = serde_json::from_slice::<Value>(&buf[..idx]) {
                    self.dispatch(value);
                }
                buf.drain(..=idx);
            }
        }
        self.transport_closed();
    }

    fn transport_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
        for (_, waiter) in self.pending.lock().unwrap().drain() {
            let _ = waiter.send(Err(Error::message("capture_pipe_closed")));
        }
        self.bindings.lock().unwrap().clear();
        self.events.lock().unwrap().clear();
    }

    fn dispatch(&self, value: Value) {
        if let Some(id) = value["id"].as_u64() {
            if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                if value.get("error").is_some() {
                    let _ = tx.send(Err(Error::message("host_operation_failed")));
                } else {
                    let _ = tx.send(Ok(value["result"].clone()));
                }
            }
            return;
        }
        self.events.lock().unwrap().retain(|_, tap| {
            if !tap.accepts(&value) {
                return true;
            }
            tap.tx.try_send(value.clone()).is_ok()
        });
        if value["method"] == "Runtime.bindingCalled" {
            let name = value["params"]["name"].as_str().unwrap_or("");
            if let Some(sink) = self.bindings.lock().unwrap().get(name) {
                let payload = if sink.context {
                    json!({"payload":value["params"]["payload"],"executionContextId":value["params"]["executionContextId"],"sessionId":value["sessionId"]})
                } else {
                    value["params"]["payload"].clone()
                };
                let _ = sink.try_enqueue(payload);
            }
        }
    }

    pub fn send(&self, method: &str, params: Value, session: Option<&str>) -> Result<Value, Error> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if self.closed.load(Ordering::SeqCst) {
                return Err(Error::message("capture_pipe_closed"));
            }
            pending.insert(id, tx);
        }
        let mut message = json!({"id":id,"method":method,"params":params});
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        let mut bytes =
            serde_json::to_vec(&message).map_err(|_| Error::message("host_operation_failed"))?;
        bytes.push(0);
        if self.write.lock().unwrap().write_all(&bytes).is_err() {
            self.transport_closed();
            return Err(Error::message("capture_pipe_closed"));
        }
        let result = rx.recv_timeout(Duration::from_secs(20));
        self.pending.lock().unwrap().remove(&id);
        result.map_err(|_| Error::message("chrome_debug_pipe_timeout"))?
    }

    pub fn subscribe_page_events(
        self: &Arc<Self>,
        target: String,
        sessions: Arc<Mutex<HashSet<String>>>,
    ) -> PageEvents {
        let (tx, rx) = mpsc::sync_channel(128);
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut events = self.events.lock().unwrap();
        if !self.closed.load(Ordering::SeqCst) {
            events.insert(
                id,
                EventTap {
                    target,
                    sessions,
                    tx,
                },
            );
        }
        drop(events);
        PageEvents {
            rx,
            owner: Arc::downgrade(self),
            id,
        }
    }

    pub fn subscribe_binding(&self, name: &str) -> BindingReceiver {
        self.subscribe_scoped_binding(name, MAX_QUEUED_CAPTURE_BYTES, false)
    }

    pub fn subscribe_scoped_binding(
        &self,
        name: &str,
        max_bytes: u64,
        context: bool,
    ) -> BindingReceiver {
        let queued = Arc::new(AtomicU64::new(0));
        let (tx, rx) = mpsc::sync_channel(BINDING_QUEUE_CAP);
        let mut bindings = self.bindings.lock().unwrap();
        if !self.closed.load(Ordering::SeqCst) {
            bindings.insert(
                name.to_owned(),
                BindingSink {
                    max_bytes,
                    context,
                    tx,
                    queued: queued.clone(),
                },
            );
        }
        drop(bindings);
        BindingReceiver { rx, queued }
    }
}

impl CdpSession {
    pub fn new(cdp: Arc<Cdp>, session_id: Option<String>) -> Self {
        Self { cdp, session_id }
    }

    pub fn client(&self) -> Arc<Cdp> {
        self.cdp.clone()
    }

    pub fn session(&self) -> Option<String> {
        self.session_id.clone()
    }

    pub(crate) fn send(&self, method: &str, params: Value) -> Result<Value, Error> {
        self.cdp.send(method, params, self.session_id.as_deref())
    }

    pub fn evaluate(&self, expression: &str) -> Result<Value, Error> {
        let result = self.send(
            "Runtime.evaluate",
            json!({
                "expression": format!("({expression})()"),
                "returnByValue": true,
                "awaitPromise": true,
            }),
        )?;
        if result["exceptionDetails"].is_object() {
            let text = result["exceptionDetails"]["exception"]["description"]
                .as_str()
                .or_else(|| result["exceptionDetails"]["text"].as_str())
                .unwrap_or("host_operation_failed");
            return Err(Error::message(crate::host::safe_error(text)));
        }
        Ok(result["result"]["value"].clone())
    }

    pub fn evaluate_arg(&self, expression: &str, arg: &Value) -> Result<Value, Error> {
        let result = self.send(
            "Runtime.evaluate",
            json!({
                "expression": format!("({expression})({arg})"),
                "returnByValue": true,
                "awaitPromise": true,
            }),
        )?;
        if result["exceptionDetails"].is_object() {
            return Err(Error::message("host_operation_failed"));
        }
        Ok(result["result"]["value"].clone())
    }

    pub fn wait_function(&self, expression: &str, timeout: Duration) -> Result<(), Error> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.evaluate(expression)? == true {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(50));
        }
        Err(Error::message("extension_ready_timeout"))
    }

    pub fn url(&self) -> Result<String, Error> {
        let tree = self.send("Page.getFrameTree", json!({}))?;
        tree["frameTree"]["frame"]["url"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::message("host_surface_lost"))
    }

    pub fn navigate(&self, url: &str) -> Result<(), Error> {
        self.send("Page.enable", json!({}))?;
        self.send("Runtime.enable", json!({}))?;
        self.send(
            "Page.navigate",
            json!({"url": url, "transitionType": "typed"}),
        )?;
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if self.url().ok().as_deref() == Some(url) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(50));
        }
        Err(Error::message("capture_target_lost"))
    }

    pub fn screenshot_jpeg(&self, clip: &Value) -> Result<Vec<u8>, Error> {
        let result = self.send(
            "Page.captureScreenshot",
            json!({
                "format": "jpeg",
                "quality": 65,
                "clip": {
                    "x": clip["x"],
                    "y": clip["y"],
                    "width": clip["width"],
                    "height": clip["height"],
                    "scale": 1
                }
            }),
        )?;
        let data = result["data"]
            .as_str()
            .ok_or_else(|| Error::message("host_operation_failed"))?;
        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
            .map_err(|_| Error::message("host_operation_failed"))
    }

    pub fn click(&self, x: f64, y: f64) -> Result<(), Error> {
        self.send(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseMoved","x":x,"y":y,"button":"none"}),
        )?;
        self.send(
            "Input.dispatchMouseEvent",
            json!({"type":"mousePressed","x":x,"y":y,"button":"left","clickCount":1}),
        )?;
        self.send(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseReleased","x":x,"y":y,"button":"left","clickCount":1}),
        )?;
        Ok(())
    }

    pub fn press(&self, key: &str) -> Result<(), Error> {
        self.send(
            "Input.dispatchKeyEvent",
            json!({"type":"keyDown","key":key,"code":key,"windowsVirtualKeyCode":0}),
        )?;
        self.send(
            "Input.dispatchKeyEvent",
            json!({"type":"keyUp","key":key,"code":key,"windowsVirtualKeyCode":0}),
        )?;
        Ok(())
    }

    pub fn add_binding(&self, name: &str) -> Result<BindingReceiver, Error> {
        self.send("Runtime.enable", json!({}))?;
        self.send("Runtime.addBinding", json!({"name": name}))?;
        // Chrome's Runtime.addBinding only accepts a string. The capture
        // extension calls deliverChunk({generation,data}); stringify so the
        // first WebM chunk is not rejected as capture_pipe_closed.
        self.evaluate_arg(BINDING_STRINGIFY_WRAP, &json!(name))?;
        Ok(self.cdp.subscribe_binding(name))
    }

    pub fn frame_tree(&self) -> Result<Value, Error> {
        self.send("Page.getFrameTree", json!({}))
    }

    pub fn find_child_frame(&self, url: &str) -> Result<Option<String>, Error> {
        self.find_selected_frame(url, "")
    }

    /// Bind to the iframe TARGET_JS selected (name = component+slot), not the
    /// first frame that happens to share that URL.
    pub fn find_selected_frame(&self, url: &str, name: &str) -> Result<Option<String>, Error> {
        let tree = self.frame_tree()?;
        Ok(find_bound_frame(&tree["frameTree"], url, name))
    }

    pub fn isolated_world(&self, frame_id: &str, name: &str) -> Result<i64, Error> {
        let result = self.send(
            "Page.createIsolatedWorld",
            json!({
                "frameId": frame_id,
                "worldName": name,
                "grantUniveralAccess": false
            }),
        )?;
        result["executionContextId"]
            .as_i64()
            .ok_or_else(|| Error::message("host_operation_failed"))
    }

    pub fn evaluate_in_context(&self, expression: &str, context_id: i64) -> Result<Value, Error> {
        let result = self.send(
            "Runtime.evaluate",
            json!({
                "expression": format!("({expression})()"),
                "contextId": context_id,
                "returnByValue": true,
                "awaitPromise": true,
            }),
        )?;
        if result["exceptionDetails"].is_object() {
            let text = result["exceptionDetails"]["exception"]["description"]
                .as_str()
                .or_else(|| result["exceptionDetails"]["text"].as_str())
                .unwrap_or("host_operation_failed");
            return Err(Error::message(crate::host::safe_error(text)));
        }
        Ok(result["result"]["value"].clone())
    }

    pub fn hover(&self, x: f64, y: f64) -> Result<(), Error> {
        self.send(
            "Input.dispatchMouseEvent",
            json!({"type":"mouseMoved","x":x,"y":y,"button":"none"}),
        )?;
        Ok(())
    }

    pub fn create_target(cdp: &Arc<Cdp>, url: &str) -> Result<(String, CdpSession), Error> {
        let created = cdp.send("Target.createTarget", json!({"url": url}), None)?;
        let target_id = created["targetId"]
            .as_str()
            .ok_or_else(|| Error::message("host_start_failed"))?
            .to_owned();
        let attached = cdp.send(
            "Target.attachToTarget",
            json!({"targetId": target_id, "flatten": true}),
            None,
        )?;
        let session_id = attached["sessionId"].as_str().map(str::to_owned);
        Ok((target_id, CdpSession::new(cdp.clone(), session_id)))
    }

    pub fn get_targets(cdp: &Arc<Cdp>) -> Result<Vec<Value>, Error> {
        let result = cdp.send("Target.getTargets", json!({}), None)?;
        Ok(result["targetInfos"]
            .as_array()
            .cloned()
            .unwrap_or_default())
    }

    pub fn trigger_action(cdp: &Arc<Cdp>, extension_id: &str, href: &str) -> Result<(), Error> {
        // getTargets excludes browser-level tab targets by default. A page
        // target can be attached for DOM operations but cannot grant activeTab.
        let targets = cdp.send(
            "Target.getTargets",
            json!({"filter": [{"type": "tab", "exclude": false}, {"exclude": true}]}),
            None,
        )?;
        let target_id = capture_action_target(&targets["targetInfos"], href)?;
        // Chrome runs the toolbar action on the window's active tab, even
        // when triggerAction names another tab. Opening capture.html made
        // that private extension page active; restore the admitted page first.
        cdp.send(
            "Target.activateTarget",
            json!({"targetId": target_id}),
            None,
        )?;
        cdp.send(
            "Extensions.triggerAction",
            json!({"id": extension_id, "targetId": target_id}),
            None,
        )?;
        Ok(())
    }

    pub fn load_unpacked(cdp: &Arc<Cdp>, path: &str) -> Result<String, Error> {
        let result = cdp.send("Extensions.loadUnpacked", json!({"path": path}), None)?;
        result["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::message("host_start_failed"))
    }
}

pub fn adopt_pipe(read: File, write: File) -> Result<Arc<Cdp>, Error> {
    Cdp::attach(read, write)
}

/// Only the unique browser tab for the admitted presentation may receive
/// the extension action. Page targets and unrelated tabs never grant capture.
pub(crate) fn capture_action_target(targets: &Value, href: &str) -> Result<String, Error> {
    let matches: Vec<&Value> = targets
        .as_array()
        .into_iter()
        .flatten()
        .filter(|target| target["type"] == "tab" && target["url"].as_str() == Some(href))
        .collect();
    if matches.len() != 1 {
        return Err(Error::message("capture_target_mismatch"));
    }
    matches[0]["targetId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| Error::message("capture_target_mismatch"))
}

/// Chrome `Runtime.addBinding` injects a string-only function. Wrap it so the
/// extension's `deliverChunk({generation,data})` becomes a JSON string.
pub(crate) const BINDING_STRINGIFY_WRAP: &str = r#"(name) => {
  const raw = globalThis[name];
  if (typeof raw !== 'function') return false;
  if (raw.__novaStringifyWrap) return true;
  const wrapped = (payload) => raw(typeof payload === 'string' ? payload : JSON.stringify(payload));
  wrapped.__novaStringifyWrap = true;
  globalThis[name] = wrapped;
  return true;
}"#;

/// Bind only the named player (`nova-media:<component>:<slot>`).
/// Never fall back to the first same-URL iframe — auth and screenshots
/// would inspect a different frame than the selected slot.
pub(crate) fn find_bound_frame(node: &Value, url: &str, name: &str) -> Option<String> {
    let _ = url;
    if name.is_empty() {
        return None;
    }
    find_frame_by_name(node, name)
}

fn find_frame_by_name(node: &Value, name: &str) -> Option<String> {
    if node["frame"]["name"].as_str() == Some(name) {
        return node["frame"]["id"].as_str().map(str::to_owned);
    }
    node["childFrames"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| find_frame_by_name(child, name))
}

#[cfg(test)]
fn find_frame_id(node: &Value, url: &str) -> Option<String> {
    if node["frame"]["url"].as_str() == Some(url) {
        return node["frame"]["id"].as_str().map(str::to_owned);
    }
    node["childFrames"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| find_frame_id(child, url))
}

pub(crate) fn frame_loader_id(node: &Value, frame_id: &str) -> Option<String> {
    if node["frame"]["id"].as_str() == Some(frame_id) {
        return node["frame"]["loaderId"].as_str().map(str::to_owned);
    }
    node["childFrames"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|child| frame_loader_id(child, frame_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_action_requires_unique_matching_tab_not_page() {
        let href = "http://127.0.0.1:1234/appliance";
        let targets = json!([
            {"type":"page", "url":href, "targetId":"page-id"},
            {"type":"tab", "url":href, "targetId":"tab-id"},
            {"type":"tab", "url":"about:blank", "targetId":"other"}
        ]);
        assert_eq!(capture_action_target(&targets, href).unwrap(), "tab-id");
        assert!(capture_action_target(&json!([targets[0]]), href).is_err());
        assert!(capture_action_target(&json!([targets[1], targets[1]]), href).is_err());
        assert!(capture_action_target(&json!([]), href).is_err());
    }

    #[test]
    fn add_binding_wraps_object_payloads_as_json_strings() {
        assert!(BINDING_STRINGIFY_WRAP.contains("JSON.stringify"));
        assert!(BINDING_STRINGIFY_WRAP.contains("typeof payload === 'string'"));
        assert!(BINDING_STRINGIFY_WRAP.contains("__novaStringifyWrap"));
    }

    #[test]
    fn frame_tree_walk_finds_nested_provider_src() {
        let tree = json!({
            "frame": {"id":"root","url":"https://nova.ardabot.ai/appliance"},
            "childFrames": [{
                "frame": {"id":"media","url":"https://www.youtube.com/embed/abcdefghijk"},
                "childFrames": []
            }]
        });
        assert_eq!(
            find_frame_id(&tree, "https://www.youtube.com/embed/abcdefghijk").as_deref(),
            Some("media")
        );
        assert_eq!(
            find_frame_id(&tree, "https://player.vimeo.com/video/1"),
            None
        );
    }

    #[test]
    fn selected_iframe_wins_over_the_first_same_url() {
        let url = "https://www.youtube.com/embed/abcdefghijk";
        let tree = json!({
            "frame": {"id":"root","url":"https://nova.ardabot.ai/appliance"},
            "childFrames": [
                {
                    "frame": {
                        "id":"first",
                        "url":url,
                        "name":"nova-media:comp-a:player",
                        "loaderId":"load-a"
                    },
                    "childFrames": []
                },
                {
                    "frame": {
                        "id":"second",
                        "url":url,
                        "name":"nova-media:comp-b:player",
                        "loaderId":"load-b"
                    },
                    "childFrames": []
                }
            ]
        });
        assert_eq!(
            find_bound_frame(&tree, url, "nova-media:comp-b:player").as_deref(),
            Some("second")
        );
        assert_eq!(
            find_bound_frame(&tree, url, "nova-media:comp-a:player").as_deref(),
            Some("first")
        );
        assert_eq!(
            find_bound_frame(&tree, url, "").as_deref(),
            None,
            "empty name must not bind the first same-URL frame"
        );
        assert_eq!(
            find_bound_frame(&tree, url, "nova-media:comp-c:player").as_deref(),
            None,
            "a missing named player must fail closed, not fall back to the first URL"
        );
        assert_eq!(frame_loader_id(&tree, "second").as_deref(), Some("load-b"));
    }

    #[test]
    fn two_frames_sharing_a_url_do_not_bind_the_wrong_player() {
        let url = "https://www.youtube.com/embed/shared";
        let tree = json!({
            "frame": {"id":"root","url":"https://nova.ardabot.ai/appliance"},
            "childFrames": [
                {
                    "frame": {
                        "id":"wrong",
                        "url":url,
                        "name":"nova-media:comp-a:player"
                    },
                    "childFrames": []
                },
                {
                    "frame": {
                        "id":"right",
                        "url":url,
                        "name":"nova-media:comp-b:player"
                    },
                    "childFrames": []
                }
            ]
        });
        assert_eq!(
            find_bound_frame(&tree, url, "nova-media:comp-b:player").as_deref(),
            Some("right")
        );
        assert_ne!(
            find_bound_frame(&tree, url, "nova-media:comp-b:player").as_deref(),
            Some("wrong")
        );
        assert_eq!(
            find_bound_frame(&tree, url, "nova-media:missing:player").as_deref(),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn browser_pipe_eof_releases_pending_calls_and_channels_without_replaying() {
        use std::os::fd::OwnedFd;
        use std::os::unix::net::UnixStream;
        let (client, mut browser) = UnixStream::pair().unwrap();
        let read: OwnedFd = client.try_clone().unwrap().into();
        let write: OwnedFd = client.into();
        let cdp = Cdp::attach(File::from(read), File::from(write)).unwrap();
        let (binding, receiver) = binding_pair();
        cdp.bindings
            .lock()
            .unwrap()
            .insert("fixture".into(), binding);
        let caller = cdp.clone();
        let request = thread::spawn(move || {
            caller.send(
                "Runtime.evaluate",
                json!({"expression":"syntheticMutation()"}),
                None,
            )
        });
        let mut bytes = [0; 1024];
        browser
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        assert!(browser.read(&mut bytes).unwrap() > 0);
        let before = Instant::now();
        drop(browser); // Abrupt owned Chrome termination: request outcome is unknown.
        assert_eq!(
            request.join().unwrap().unwrap_err().to_string(),
            "capture_pipe_closed"
        );
        assert!(before.elapsed() < Duration::from_secs(1));
        assert!(cdp.pending.lock().unwrap().is_empty());
        assert!(cdp
            .subscribe_binding("after-close")
            .rx
            .recv_timeout(Duration::from_millis(100))
            .is_err());
        assert!(cdp
            .subscribe_page_events("fixture".into(), Arc::new(Mutex::new(HashSet::new())))
            .rx
            .recv_timeout(Duration::from_millis(100))
            .is_err());
        assert!(receiver.rx.recv_timeout(Duration::from_secs(1)).is_err());
        assert_eq!(
            cdp.send("Runtime.evaluate", json!({}), None)
                .unwrap_err()
                .to_string(),
            "capture_pipe_closed"
        );
    }

    fn binding_pair() -> (BindingSink, BindingReceiver) {
        let queued = Arc::new(AtomicU64::new(0));
        let (tx, rx) = mpsc::sync_channel(BINDING_QUEUE_CAP);
        (
            BindingSink {
                max_bytes: MAX_QUEUED_CAPTURE_BYTES,
                context: false,
                tx,
                queued: queued.clone(),
            },
            BindingReceiver { rx, queued },
        )
    }

    #[test]
    fn binding_queue_rejects_over_budget_before_enqueue() {
        let (sink, rx) = binding_pair();
        let over = Value::String("x".repeat((MAX_QUEUED_CAPTURE_BYTES as usize) + 1));
        assert!(!sink.try_enqueue(over));
        assert_eq!(rx.queued_bytes(), 0);
        assert!(rx.rx.try_recv().is_err());
    }

    #[test]
    fn binding_queue_counts_queued_bytes_before_accept() {
        let (sink, rx) = binding_pair();
        let chunk = Value::String("y".repeat(600 * 1024));
        assert!(sink.try_enqueue(chunk.clone()));
        assert_eq!(rx.queued_bytes(), 600 * 1024);
        assert!(!sink.try_enqueue(chunk), "second chunk would exceed 1 MiB");
        assert_eq!(rx.queued_bytes(), 600 * 1024);
        let got = rx.recv().unwrap();
        assert_eq!(got.as_str().unwrap().len(), 600 * 1024);
        assert_eq!(rx.queued_bytes(), 0);
    }
    #[test]
    fn browser_event_tap_excludes_capture_and_other_screen_sessions() {
        let (tx, _) = mpsc::sync_channel(1);
        let sessions = Arc::new(Mutex::new(HashSet::from(["owned-page".to_owned()])));
        let tap = EventTap {
            target: "owned-target".into(),
            sessions: sessions.clone(),
            tx,
        };
        assert!(!tap.accepts(&json!({"sessionId":"capture-extension","method":"Runtime.bindingCalled","params":{"name":"deliverChunk","payload":"private-av"}})));
        assert!(!tap
            .accepts(&json!({"sessionId":"another-screen","method":"Runtime.consoleAPICalled"})));
        assert!(tap.accepts(&json!({"sessionId":"owned-page","method":"Target.attachedToTarget","params":{"sessionId":"owned-child"}})));
        assert!(tap.accepts(&json!({"sessionId":"owned-child","method":"Page.frameNavigated"})));
    }
}
