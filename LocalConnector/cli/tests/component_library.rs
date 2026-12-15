//! CLI and stdio MCP coverage, using disposable host state and no receivers.
use serde_json::{json, Value};
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
};
const SCREEN: &str = "00000000-0000-0000-0000-000000000001";
fn run(dir: &Path, command: &str, args: Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .arg(command)
        .env("NOVA_LOCAL_STATE_DIR", dir)
        .env("NOVA_ORIGIN", "https://nova.ardabot.ai")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{args}").unwrap();
    serde_json::from_slice(&child.wait_with_output().unwrap().stdout).unwrap()
}
fn create() -> Value {
    json!({"screenID":SCREEN,"name":"weather","title":"Weather","format":"html","source":"<h1>Sunny</h1>","operationID":"create","expectedRevision":0})
}
#[test]
fn cli_offline_crud_and_mcp_share_persistent_library() {
    let dir = tempfile::tempdir().unwrap();
    for bad in [
        Value::Null,
        json!(" Weather"),
        json!("weather "),
        json!("../weather"),
    ] {
        let mut args = create();
        args["name"] = bad;
        assert_eq!(run(dir.path(), "create_saved_component", args)["ok"], false);
    }
    let first = run(dir.path(), "create_saved_component", create());
    assert_eq!(first["ok"], true);
    assert_eq!(first, run(dir.path(), "create_saved_component", create()));
    let mut other = create();
    other["name"] = json!("clock");
    other["operationID"] = json!("clock");
    other["expectedRevision"] = json!(1);
    assert_eq!(run(dir.path(), "create_saved_component", other)["ok"], true);
    let rename = json!({"screenID":SCREEN,"name":"weather","newName":"clock","operationID":"rename","expectedRevision":2});
    assert_eq!(
        run(dir.path(), "update_saved_component", rename)["ok"],
        false
    );
    let changed = run(
        dir.path(),
        "update_saved_component",
        json!({"screenID":SCREEN,"name":"weather","newName":"boston-weather","operationID":"rename","expectedRevision":2}),
    );
    assert_eq!(changed["component"]["id"], first["component"]["id"]);
    let response = run(
        dir.path(),
        "mcp",
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_saved_component","arguments":{"screenID":SCREEN,"name":"boston-weather"}}}),
    );
    let read: Value =
        serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(read["component"]["source"], "<h1>Sunny</h1>");
    assert_eq!(read["revision"], 3);
    // No legacy receiver execution or accidental launch when no host is bound.
    assert_eq!(
        run(
            dir.path(),
            "show_component",
            json!({"screenID":SCREEN,"name":"boston-weather","operationID":"show","expectedRevision":0})
        )["error"],
        "saved_component_requires_streaming_host"
    );
    let updated = run(
        dir.path(),
        "update_saved_component",
        json!({"screenID":SCREEN,"name":"boston-weather","source":"<h1>Rain</h1>","operationID":"edit","expectedRevision":3}),
    );
    assert_eq!(updated["ok"], true);
    let listed = run(
        dir.path(),
        "list_saved_components",
        json!({"screenID":SCREEN}),
    );
    assert!(!listed.to_string().contains("<h1>"));
    assert_eq!(listed["revision"], 4);
    assert_eq!(
        run(
            dir.path(),
            "delete_saved_component",
            json!({"screenID":SCREEN,"name":"boston-weather","operationID":"delete","expectedRevision":4})
        )["ok"],
        true
    );
    assert_eq!(
        run(
            dir.path(),
            "read_saved_component",
            json!({"screenID":SCREEN,"name":"boston-weather"})
        )["ok"],
        false
    );
}
#[test]
fn cloud_display_tools_save_without_a_running_relay_or_renderer() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("display")).unwrap();
    std::fs::write(
        dir.path().join("display/current.json"),
        json!({"origin":"http://127.0.0.1:1","deviceID":SCREEN}).to_string(),
    )
    .unwrap();
    let mut args = create();
    args.as_object_mut().unwrap().remove("screenID");
    assert_eq!(
        run(
            dir.path(),
            "display-control",
            json!({"name":"create_saved_component","args":args})
        )["ok"],
        true
    );
    let tools = run(dir.path(), "display-tools", json!({}));
    assert!(tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["name"] == "show_component"));
    assert_eq!(
        run(
            dir.path(),
            "display-control",
            json!({"name":"list_saved_components","args":{}})
        )["components"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // Same state directory, different origin: no cross-namespace lookup.
    assert_eq!(
        run(
            dir.path(),
            "list_saved_components",
            json!({"screenID":SCREEN})
        )["components"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn internationalized_source_uses_the_tool_utf16_limit_for_create_and_update() {
    let dir = tempfile::tempdir().unwrap();
    let source = format!("<p>{}</p>", "天".repeat(85_000));
    assert!(source.len() > 240_000);
    let mut args = create();
    args["source"] = json!(source);
    assert_eq!(run(dir.path(), "create_saved_component", args)["ok"], true);
    let replacement = format!("<p>{}</p>", "雨".repeat(85_000));
    assert_eq!(
        run(
            dir.path(),
            "update_saved_component",
            json!({"screenID":SCREEN,"name":"weather","source":replacement,"operationID":"update-unicode","expectedRevision":1})
        )["ok"],
        true
    );
    let read = run(
        dir.path(),
        "read_saved_component",
        json!({"screenID":SCREEN,"name":"weather"}),
    );
    assert_eq!(read["component"]["source"], replacement);
    assert_eq!(
        run(
            dir.path(),
            "update_saved_component",
            json!({"screenID":SCREEN,"name":"weather","source":"x".repeat(240_001),"operationID":"oversized","expectedRevision":2})
        )["ok"],
        false
    );
}
