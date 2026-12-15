use std::time::Duration;

use serde_json::Value;

use crate::cast::protocol::NS_NOVA;
use crate::error::Error;

#[derive(Debug, Clone, Default)]
pub struct LaunchWatch {
    pub app_id: String,
    pub started: bool,
    pub failure: Option<String>,
    pub status_app_id: Option<String>,
    pub standby: Option<bool>,
    pub transport_id: Option<String>,
    pub session_id: Option<String>,
    pub nova_namespace: bool,
    pub nova_message: bool,
    pub authorize: bool,
    pub pair_state: bool,
}

impl LaunchWatch {
    pub fn new(app_id: impl Into<String>) -> Self {
        Self {
            app_id: app_id.into(),
            ..Default::default()
        }
    }

    pub fn observe_receiver_status(&mut self, payload: &Value) {
        let status = payload.get("status").unwrap_or(payload);
        if let Some(standby) = status.get("isStandBy").and_then(Value::as_bool) {
            self.standby = Some(standby);
        }
        let apps = status
            .get("applications")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let matching = apps.iter().find(|app| {
            app.get("appId")
                .and_then(Value::as_str)
                .is_some_and(|id| id.eq_ignore_ascii_case(&self.app_id))
        });
        let transport = matching.and_then(|app| nonempty(app, "transportId"));
        let session = matching.and_then(|app| nonempty(app, "sessionId"));
        if self.transport_id != transport || self.session_id != session || matching.is_none() {
            self.nova_message = false;
            self.authorize = false;
            self.pair_state = false;
        }
        self.started = matching.is_some();
        self.transport_id = transport;
        self.session_id = session;
        self.nova_namespace = matching.is_some_and(|app| namespaces_include(app, NS_NOVA));
        self.status_app_id = matching
            .or_else(|| apps.first())
            .and_then(|app| app.get("appId").and_then(Value::as_str))
            .map(str::to_string);
    }

    pub fn ready(&self) -> bool {
        self.started && self.transport_id.is_some() && self.session_id.is_some()
    }

    pub fn observe_launch_error(&mut self, payload: &Value) {
        let reason = payload
            .get("reason")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        self.failure = Some(reason.to_string());
    }

    pub fn status_blurb(&self) -> String {
        format!(
            "app_id={} standby={} session_ready={} transport_ready={} nova_namespace={} nova_message={} authorize={} pair={}",
            self.status_app_id.as_deref().unwrap_or("None"),
            self.standby
                .map(|v| if v { "True" } else { "False" })
                .unwrap_or("None"),
            self.session_id.is_some(),
            self.transport_id.is_some(),
            if self.nova_namespace { "True" } else { "False" },
            if self.nova_message { "True" } else { "False" },
            if self.authorize { "True" } else { "False" },
            if self.pair_state { "True" } else { "False" }
        )
    }
}

fn nonempty(app: &Value, key: &str) -> Option<String> {
    app.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
}

fn namespaces_include(app: &Value, namespace: &str) -> bool {
    app.get("namespaces")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items.iter().any(|item| {
                item.as_str() == Some(namespace)
                    || item.get("name").and_then(Value::as_str) == Some(namespace)
            })
        })
}

/// Chromecast Ultra reports RECEIVER_STATUS (app started) while /cast is still
/// downloading CAF. A single hello on that first status is dropped. Retry until
/// the pairing link arrives — a Connecting state without pair is not enough.
pub fn should_hello(
    started: bool,
    has_transport: bool,
    paired: bool,
    since_last_hello: Option<Duration>,
    interval: Duration,
) -> bool {
    if !started || !has_transport || paired {
        return false;
    }
    match since_last_hello {
        None => true,
        Some(elapsed) => elapsed >= interval,
    }
}

pub fn did_not_start(app_id: &str, watch: &LaunchWatch) -> Error {
    Error::cast(
        "receiver_not_launched",
        format!(
            "Cast receiver {app_id} did not stay running on this device ({}). \
A successful Default Media Receiver launch does not mean Canvas can run. \
Typical causes: the /cast page was killed before CAF start(), the Cast \
Developer Console does not enable Chromecast/Chromecast Ultra for this app, \
or an unpublished receiver on an unregistered serial. Inspect the TV, then \
reset_launch before retrying.",
            watch.status_blurb()
        ),
    )
}

pub fn launch_error(app_id: &str, failure: &str) -> Error {
    Error::cast(
        "launch_error",
        format!(
            "Cast rejected receiver {app_id} ({failure}). Default Media Receiver working does \
not mean Canvas can run. Confirm C7FCF205 includes Chromecast/\
Chromecast Ultra in the Cast Developer Console, inspect the TV, then \
reset_launch."
        ),
    )
}

pub fn pairing_timeout(app_id: &str, pair_timeout_secs: u64, watch: &LaunchWatch) -> Error {
    Error::cast(
        "pairing_timeout",
        format!(
            "Receiver {app_id} started but did not provide a pairing link within {pair_timeout_secs}s \
(waiting for a Cast namespace state message with pair; {}). \
Firmware can report the app running before CAF start() opens the custom namespace; \
hello sent only once is dropped on Chromecast Ultra. After hello, authorize and the \
pairing link must still be delivered — a Connecting state without pair is not enough. \
Inspect the screen, then reset_launch before retrying.",
            watch.status_blurb()
        ),
    )
}

/// Pure launch-watch state machine used by the live CAST-v2 loop and unit tests.
pub fn evaluate_wait(
    watch: &LaunchWatch,
    paired: bool,
    elapsed_secs: f64,
    pair_timeout: f64,
    start_deadline: f64,
) -> Result<WaitOutcome, Error> {
    if let Some(failure) = &watch.failure {
        return Err(launch_error(&watch.app_id, failure));
    }
    if paired && watch.ready() && watch.pair_state {
        return Ok(WaitOutcome::Paired);
    }
    if elapsed_secs >= pair_timeout {
        if !watch.ready() {
            return Err(did_not_start(&watch.app_id, watch));
        }
        return Err(pairing_timeout(&watch.app_id, pair_timeout as u64, watch));
    }
    if elapsed_secs >= start_deadline && !watch.ready() {
        return Err(did_not_start(&watch.app_id, watch));
    }
    Ok(WaitOutcome::Continue)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitOutcome {
    Continue,
    Paired,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tracks_app_start() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.observe_receiver_status(
            &json!({"status":{"applications":[{"appId":null}],"isStandBy":true}}),
        );
        assert!(!watch.started);
        watch.observe_receiver_status(&json!({
            "status":{"applications":[{"appId":"C7FCF205","transportId":"web-1"}],"isStandBy":false}
        }));
        assert!(watch.started);
        assert_eq!(watch.transport_id.as_deref(), Some("web-1"));
        assert!(!watch.nova_namespace);
    }

    #[test]
    fn tracks_custom_namespace_when_caf_registers_it() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.observe_receiver_status(&json!({
            "status":{"applications":[{
                "appId":"C7FCF205",
                "transportId":"web-1",
                "namespaces":[{"name":"urn:x-cast:com.google.cast.tp.connection"}]
            }]}
        }));
        assert!(!watch.nova_namespace);
        watch.observe_receiver_status(&json!({
            "status":{"applications":[{
                "appId":"C7FCF205",
                "transportId":"web-1",
                "namespaces":[
                    {"name":"urn:x-cast:com.google.cast.tp.connection"},
                    {"name":"urn:x-cast:ai.ardabot.nova"}
                ]
            }]}
        }));
        assert!(watch.nova_namespace);
    }

    #[test]
    fn retries_hello_until_pair_arrives() {
        let interval = Duration::from_secs(2);
        assert!(should_hello(true, true, false, None, interval));
        assert!(!should_hello(
            true,
            true,
            false,
            Some(Duration::from_millis(500)),
            interval
        ));
        assert!(should_hello(
            true,
            true,
            false,
            Some(Duration::from_secs(2)),
            interval
        ));
        assert!(!should_hello(
            true,
            true,
            true,
            Some(Duration::from_secs(5)),
            interval
        ));
        assert!(!should_hello(false, true, false, None, interval));
        assert!(!should_hello(true, false, false, None, interval));
    }

    #[test]
    fn receiver_did_not_start_is_actionable() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.status_app_id = None;
        watch.standby = Some(true);
        let err = did_not_start("C7FCF205", &watch);
        assert_eq!(err.code(), Some("receiver_not_launched"));
        let text = err.to_string();
        assert!(text.contains("app_id=None"));
        assert!(text.contains("standby=True"));
        assert!(text.contains("Default Media Receiver"));
        assert!(text.contains("reset_launch"));
    }

    #[test]
    fn fails_fast_when_app_never_starts() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.observe_receiver_status(&json!({"status":{"isStandBy":true}}));
        let err = evaluate_wait(&watch, false, 0.2, 0.2, 0.0).unwrap_err();
        assert_eq!(err.code(), Some("receiver_not_launched"));
    }

    #[test]
    fn reports_timeout_once_app_started() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.observe_receiver_status(&json!({
            "status":{"applications":[{"appId":"C7FCF205","sessionId":"session-1","transportId":"web-1"}],"isStandBy":false}
        }));
        let err = evaluate_wait(&watch, false, 0.05, 0.05, 0.0).unwrap_err();
        assert_eq!(err.code(), Some("pairing_timeout"));
        assert!(err.to_string().contains("state message with pair"));
        assert!(err.to_string().contains("nova_namespace=False"));
        assert!(err.to_string().contains("nova_message=False"));
        assert!(err.to_string().contains("authorize=False"));
        assert!(err.to_string().contains("pair=False"));
        assert!(err.to_string().contains("hello sent only once"));
    }
    #[test]
    fn failure_and_missing_session_override_stale_pair() {
        let mut watch = LaunchWatch::new("C7FCF205");
        watch.observe_receiver_status(&json!({"status":{"applications":[{
            "appId":"C7FCF205", "sessionId":"session-1", "transportId":"web-1"
        }]}}));
        watch.pair_state = true;
        assert_eq!(
            evaluate_wait(&watch, true, 0.0, 90.0, 15.0).unwrap(),
            WaitOutcome::Paired
        );
        watch.observe_launch_error(&json!({"reason":"CANCELLED"}));
        assert_eq!(
            evaluate_wait(&watch, true, 0.0, 90.0, 15.0)
                .unwrap_err()
                .code(),
            Some("launch_error")
        );
        watch.failure = None;
        watch.observe_receiver_status(&json!({"status":{"applications":[{"appId":"C7FCF205"}]}}));
        assert!(!watch.ready());
        assert!(!watch.pair_state);
        assert_eq!(
            evaluate_wait(&watch, true, 15.0, 90.0, 15.0)
                .unwrap_err()
                .code(),
            Some("receiver_not_launched")
        );
    }
}
