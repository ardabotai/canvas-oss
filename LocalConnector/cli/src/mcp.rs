//! Newline-delimited stdio MCP. Stdout contains only JSON-RPC responses.
use crate::{
    cli,
    connector::{CastClient, Connector},
    contract,
    http::HttpClient,
    secrets, streaming, Error,
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

const MAX_LINE: usize = 350_000;
fn reply(id: Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
fn tool_error(message: &str) -> Value {
    json!({"isError":true,"content":[{"type":"text","text":message}]})
}

fn tool_content(name: &str, mut result: Value) -> Value {
    if name == "host_observe" && result.get("image").is_some() {
        let image = result.as_object_mut().unwrap().remove("image").unwrap();
        let mime = result
            .as_object_mut()
            .unwrap()
            .remove("mimeType")
            .unwrap_or_else(|| json!("image/png"));
        return json!({"content":[{"type":"text","text":result.to_string()},{"type":"image","mimeType":mime,"data":image}]});
    }
    if name == "screenshot_draft" && result.pointer("/result/image").is_some() {
        let image = result["result"]
            .as_object_mut()
            .unwrap()
            .remove("image")
            .unwrap();
        return json!({
            "content":[
                {"type":"image","mimeType":"image/png","data":image},
                {"type":"text","text":result.to_string()}
            ]
        });
    }
    let failed = result.get("ok") == Some(&json!(false));
    let mut value = json!({"content":[{"type":"text","text":result.to_string()}]});
    if failed {
        value["isError"] = json!(true);
    }
    value
}

fn tool_failure(error: &Error) -> Value {
    match error {
        Error::Detailed { .. } => tool_error(&secrets::tool_result(error.to_json()).to_string()),
        _ => tool_error(&error.to_string()),
    }
}

pub fn dispatch<H: HttpClient, C: CastClient>(
    connector: &mut Connector<'_, H, C>,
    request: Value,
    busy: bool,
) -> Option<Value> {
    let id = request.get("id").cloned();
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || id
            .as_ref()
            .is_some_and(|v| !(v.is_string() || v.is_number()))
    {
        return Some(error(id.unwrap_or(Value::Null), -32600, "Invalid Request"));
    }
    let id = id?; // Notifications (including initialized/cancelled) have no response.
    let method = request["method"].as_str().unwrap();
    let result = match method {
        "initialize" => {
            let requested = request["params"]["protocolVersion"].as_str().unwrap_or("");
            let version = if ["2024-11-05", "2025-03-26", "2025-06-18"].contains(&requested) {
                requested
            } else {
                "2025-06-18"
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"nova-cast","title":"Canvas","version":env!("CARGO_PKG_VERSION")},"instructions":contract::contract()["instructions"]})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":contract::contract()["tools"]}),
        "tools/call" => {
            if busy {
                tool_error("Connector busy; wait for the current operation.")
            } else if let Some(name) = request["params"]["name"].as_str() {
                let args = request["params"]
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match cli::execute(connector, name, args) {
                    Ok(result) => tool_content(name, secrets::tool_result(result)),
                    Err(e) => tool_failure(&e),
                }
            } else {
                return Some(error(id, -32602, "Invalid params"));
            }
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(reply(id, result))
}
pub fn serve<H: HttpClient, C: CastClient>(
    connector: &mut Connector<'_, H, C>,
) -> Result<(), Error> {
    let (tx, rx) = mpsc::sync_channel(16);
    let busy = Arc::new(AtomicBool::new(false));
    let reading_busy = busy.clone();
    thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut reader = stdin.lock();
        loop {
            let mut line = Vec::new();
            // Bound allocation before JSON parsing. Oversized messages fail and
            // close the transport rather than desynchronizing later requests.
            use std::io::Read;
            let n = match reader
                .by_ref()
                .take((MAX_LINE + 1) as u64)
                .read_until(b'\n', &mut line)
            {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            if n > MAX_LINE {
                let _ = tx.send((Err("Input too large."), false));
                break;
            }
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let request = serde_json::from_slice(&line).map_err(|_| "Parse error");
            if tx
                .send((request, reading_busy.load(Ordering::SeqCst)))
                .is_err()
            {
                break;
            }
        }
    });
    let mut out = std::io::stdout().lock();
    let mut last_tick = Instant::now();
    loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok((request, was_busy)) => {
                busy.store(true, Ordering::SeqCst);
                let response = match request {
                    Ok(r) => dispatch(connector, r, was_busy),
                    Err(message) => Some(error(Value::Null, -32700, message)),
                };
                busy.store(false, Ordering::SeqCst);
                if let Some(response) = response {
                    writeln!(out, "{response}")?;
                    out.flush()?;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if last_tick.elapsed() >= Duration::from_secs(1) {
            for session in connector.watched_sessions.clone() {
                // Only sessions explicitly used by this process are supervised;
                // opening MCP never scans or adopts saved/live household sessions.
                if let Ok(result) = streaming::reconcile(connector.store, &session, None) {
                    if ["stopped", "stopping", "failed"]
                        .contains(&result["host"]["state"].as_str().unwrap_or(""))
                    {
                        connector.watched_sessions.remove(&session);
                    }
                }
            }
            last_tick = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connector::{Connector, LiveCast};
    use crate::error::Error;
    use crate::http::HttpClient;
    use crate::store::Store;
    use serde_json::json;
    use tempfile::tempdir;

    struct MockHttp {
        handler: Box<dyn Fn(&str, &Value, Option<&str>) -> Result<Value, Error> + Send>,
    }
    impl HttpClient for MockHttp {
        fn post_json(&self, url: &str, body: Value, bearer: Option<&str>) -> Result<Value, Error> {
            (self.handler)(url, &body, bearer)
        }
    }

    #[test]
    fn screenshot_draft_lists_and_returns_image_or_draft_unavailable() {
        let dir = tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        let screen = "11111111-1111-4111-8111-111111111111";
        let draft = "12345678-1234-4234-9234-123456789012";
        let fixture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        store
            .screens_mut()
            .unwrap()
            .insert(screen.into(), json!({"token":"saved-token","name":"TV"}));
        let http = MockHttp {
            handler: Box::new(|url, body, auth| {
                assert!(url.ends_with("/control/screenshot_draft"));
                assert_eq!(auth, Some("saved-token"));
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
        let mut connector =
            Connector::new(&mut store, "https://nova.ardabot.ai", http, LiveCast).unwrap();
        let listed = dispatch(
            &mut connector,
            json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}),
            false,
        )
        .unwrap();
        let names: Vec<&str> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"screenshot_draft"));
        let shot = dispatch(
            &mut connector,
            json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"screenshot_draft","arguments":{"screenID":screen,"draftID":draft,"expectedVersion":1}}}),
            false,
        )
        .unwrap();
        assert_eq!(shot["result"].get("isError"), None);
        let parts = shot["result"]["content"].as_array().unwrap();
        assert_eq!(parts[0]["type"], "image");
        assert_eq!(parts[0]["mimeType"], "image/png");
        assert_eq!(parts[0]["data"], fixture);
        let missing = dispatch(
            &mut connector,
            json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"screenshot_draft","arguments":{"screenID":screen,"draftID":"00000000-0000-4000-8000-000000000001","expectedVersion":1}}}),
            false,
        )
        .unwrap();
        assert_eq!(missing["result"]["isError"], true);
        assert!(missing["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("No live draft to screenshot"));
    }
    #[test]
    fn streaming_tool_schemas_accept_discovery_screen_id() {
        let screen_id = "11111111-2222-f333-a444-555555555555";
        for name in [
            "host_start",
            "host_status",
            "host_stop",
            "host_stream",
            "sink_status",
            "sink_stop",
        ] {
            let tool = contract::contract()["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            let validator = jsonschema::validator_for(&tool["inputSchema"]).unwrap();
            let mut args = json!({"screenID": screen_id});
            if name == "host_stream" {
                assert!(!validator.is_valid(&args), "outputPath must be required");
                args["outputPath"] = json!("snapshot.webm");
            }
            assert!(
                validator.is_valid(&args),
                "{name} rejects discovery screenID"
            );
            assert!(contract::validate(name, args.clone()).is_ok(), "{name}");
            args["unexpected"] = json!(true);
            assert!(!validator.is_valid(&args), "{name} permits unknown fields");
        }
        assert!(contract::validate("probe", json!({"screenID": screen_id})).is_err());
    }

    #[test]
    fn detailed_timeout_tool_content_preserves_diagnostics() {
        let error = Error::detailed(
            "host_start_timeout",
            json!({
                "reason":"appliance_page_never_loaded", "timedOut":"worker_ready",
                "recoveryAttempts":2, "videoCaptured":0, "audioCaptured":0,
                "zeroFrames":true, "capability":"private"
            }),
        );
        let content = tool_failure(&error);
        assert_eq!(content["isError"], true);
        let diagnostics: Value =
            serde_json::from_str(content["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(diagnostics["error"], "host_start_timeout");
        assert_eq!(diagnostics["reason"], "appliance_page_never_loaded");
        assert_eq!(diagnostics["timedOut"], "worker_ready");
        assert_eq!(diagnostics["recoveryAttempts"], 2);
        assert_eq!(diagnostics["videoCaptured"], 0);
        assert_eq!(diagnostics["audioCaptured"], 0);
        assert_eq!(diagnostics["zeroFrames"], true);
        assert_eq!(diagnostics["capability"], "[redacted]");
    }
}
