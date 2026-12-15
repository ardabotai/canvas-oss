use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};

#[test]
fn stdio_framing_notifications_errors_and_eof() {
    let dir = tempfile::tempdir().unwrap();
    let screen = "00000000-0000-0000-0000-000000000001";
    std::fs::write(
        dir.path().join("state.json"),
        json!({"screens":{screen:{"token":"private-token"}}}).to_string(),
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .arg("mcp")
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut send = |request: &str| -> Value {
        // Deliberately fragment every request; newline framing must reassemble it.
        let (a, b) = request.split_at(request.len() / 2);
        stdin.write_all(a.as_bytes()).unwrap();
        stdin.write_all(b.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    let init = send(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}).to_string());
    assert_eq!(init["result"]["serverInfo"]["version"], "0.4.0");
    assert_eq!(init["result"]["serverInfo"]["name"], "nova-cast");
    assert_eq!(init["result"]["serverInfo"]["title"], "Canvas");
    let guide = init["result"]["instructions"].as_str().unwrap();
    assert!(guide.contains("Welcome to Canvas"));
    assert!(!guide.contains("Nova"));
    assert_eq!(send("not JSON")["error"]["code"], -32700);
    assert_eq!(send("[]")["error"]["code"], -32600);
    assert_eq!(
        send(r#"{"jsonrpc":"2.0","id":"ping","method":"ping"}"#)["result"],
        json!({})
    );
    assert_eq!(
        send(r#"{"jsonrpc":"2.0","id":4,"method":"absent"}"#)["error"]["code"],
        -32601
    );
    let tools = send(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#);
    assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 51);
    assert!(!tools["result"]["tools"].to_string().contains("Nova"));
    assert!(tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|tool| tool["name"] == "forget_screen"));
    let forgotten = send(&json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"forget_screen","arguments":{"screenID":screen,"confirmed":true}}}).to_string());
    assert_ne!(forgotten["result"]["isError"], true);
    assert!(!forgotten.to_string().contains("private-token"));
    let state: Value =
        serde_json::from_str(&std::fs::read_to_string(dir.path().join("state.json")).unwrap())
            .unwrap();
    assert!(state["screens"].as_object().unwrap().is_empty());
    stdin
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .unwrap();
    drop(stdin);
    let mut tail = String::new();
    use std::io::Read;
    stdout.read_to_string(&mut tail).unwrap();
    assert!(tail.is_empty());
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    assert!(result.stderr.is_empty());
    assert!(!dir.path().join("state.json.lock").exists());
}

#[test]
fn oversized_request_is_bounded_and_closes_stdio_without_executing_tools() {
    let dir = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_nova-cast"))
        .arg("mcp")
        .env("NOVA_LOCAL_STATE_DIR", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&vec![b'x'; 350001])
        .unwrap();
    let output = child.wait_with_output().unwrap();
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"]["message"], "Input too large.");
}
