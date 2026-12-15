//! A pinned TLS thin receiver transport. Generated code stays in owned Chrome.
use crate::{host, osutil, Error};
use base64::Engine;
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    ServerConfig, ServerConnection, StreamOwned,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{IpAddr, TcpListener, TcpStream},
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

const MAX_BODY: usize = 350_000;
const SESSION: &str = "skylight";
fn dir() -> PathBuf {
    crate::store::default_state_dir()
        .join("receiver")
        .join(SESSION)
}
fn read_config() -> Result<Value, Error> {
    Ok(serde_json::from_slice(&std::fs::read(
        dir().join("server.json"),
    )?)?)
}
fn secret() -> String {
    host::protocol::random_capability()
}
fn fingerprint(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}
fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn unb64(s: &str) -> Result<Vec<u8>, Error> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|_| Error::message("invalid_receiver_config"))
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str, Error> {
    v[k].as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| Error::message("invalid_receiver_input"))
}
fn local(command: &str, args: &Value) -> Result<Value, Error> {
    crate::process::run(
        {
            let mut c = Command::new(std::env::current_exe()?);
            c.arg(command);
            c
        },
        args,
        Duration::from_secs(90),
    )
}
fn start_source() -> Result<(String, String), Error> {
    let value = local(
        "host_start",
        &json!({"sessionID":SESSION,"presentationURL":host::PRODUCT_PRESENTATION_URL,"mode":"headless"}),
    )?;
    if value["ok"] == false {
        return Err(Error::message("receiver_host_start_failed"));
    }
    Ok((
        text(&value["binding"], "screenID")?.to_owned(),
        text(&value["binding"], "hostGeneration")?.to_owned(),
    ))
}

pub fn run(command: &str, args: Value) -> Result<Value, Error> {
    match command {
        "receiver_init" => init(args),
        "receiver_serve" => serve(),
        "receiver_stop" => host::run("host_stop", &json!({"sessionID":SESSION})),
        "receiver_claim" => claim_client(args),
        "receiver_control" => control_client(args),
        _ => Err(Error::message("unknown_receiver_command")),
    }
}
fn init(args: Value) -> Result<Value, Error> {
    let address: IpAddr = text(&args, "address")?
        .parse()
        .map_err(|_| Error::message("receiver_requires_lan_ip"))?;
    if address.is_unspecified() || address.is_multicast() {
        return Err(Error::message("receiver_requires_lan_ip"));
    }
    let port = args["port"].as_u64().unwrap_or(8453);
    if !(1024..=65535).contains(&port) {
        return Err(Error::message("invalid_receiver_port"));
    }
    osutil::create_private_dir(&dir())?;
    if dir().join("server.json").exists() {
        return Err(Error::message("receiver_already_configured"));
    }
    let cert = rcgen::generate_simple_self_signed(vec![address.to_string()])
        .map_err(|_| Error::message("receiver_certificate_failed"))?;
    let der = cert.cert.der().to_vec();
    let origin = format!(
        "https://{}:{port}",
        if address.is_ipv6() {
            format!("[{address}]")
        } else {
            address.to_string()
        }
    );
    let device = json!({"version":1,"origin":origin,"certificateSha256":fingerprint(&der),"receiverToken":secret()});
    let config = json!({"address":address.to_string(),"port":port,"certificate":b64(&der),"key":b64(&cert.key_pair.serialize_der()),"device":device});
    osutil::write_private(&dir().join("server.json"), config.to_string().as_bytes())?;
    osutil::write_private(&dir().join("device.json"), device.to_string().as_bytes())?;
    Ok(json!({"ok":true,"deviceConfigPath":dir().join("device.json"),"origin":origin}))
}
struct State {
    screen: String,
    host_generation: String,
    code: String,
    expires: u64,
    agent: Option<(String, String)>,
    generation: u64,
    ready: bool,
    source_revoked: bool,
}
impl State {
    fn new(source: (String, String)) -> Self {
        Self {
            screen: source.0,
            host_generation: source.1,
            code: secret(),
            expires: crate::connector::now_ms() + 600_000,
            agent: None,
            generation: 1,
            ready: true,
            source_revoked: false,
        }
    }
    fn refresh(&mut self) -> Result<(), Error> {
        let status = local("host_status", &json!({"sessionID":SESSION}))?;
        self.adopt_status(&status);
        Ok(())
    }
    fn adopt_status(&mut self, status: &Value) {
        let binding = &status["binding"];
        let valid = status["ok"] == true
            && binding["screenID"].as_str() == Some(self.screen.as_str())
            && binding["hostGeneration"].is_string();
        let changed =
            valid && binding["hostGeneration"].as_str() != Some(self.host_generation.as_str());
        if changed || (!valid && self.ready) {
            self.agent = None;
            self.generation += 1;
            self.rotate_code();
        }
        if valid {
            self.host_generation = binding["hostGeneration"].as_str().unwrap().to_owned();
        }
        self.ready = valid;
    }
    fn rotate_code(&mut self) {
        self.code = secret();
        self.expires = crate::connector::now_ms() + 600_000;
    }
    fn claim(&mut self, code: &str, key: &str) -> Value {
        if !self.ready
            || key.len() < 32
            || key.len() > 128
            || code != self.code
            || crate::connector::now_ms() > self.expires
        {
            return json!({"ok":false,"error":"invalid_or_expired_pairing"});
        }
        if let Some((old, token)) = &self.agent {
            if old == key {
                return json!({"ok":true,"controlToken":token});
            }
            return json!({"ok":false,"error":"already_paired"});
        }
        let token = secret();
        self.agent = Some((key.to_owned(), token.clone()));
        json!({"ok":true,"controlToken":token})
    }
}
type Tls = StreamOwned<ServerConnection, TcpStream>;
fn serve() -> Result<Value, Error> {
    let config = read_config()?;
    let cert = CertificateDer::from(unb64(text(&config, "certificate")?)?);
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(unb64(text(&config, "key")?)?));
    let tls = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .map_err(|_| Error::message("invalid_receiver_certificate"))?;
    let listener = TcpListener::bind((
        text(&config, "address")?,
        config["port"].as_u64().unwrap_or(8453) as u16,
    ))?;
    // Never resurrect an old agent after a broker restart. Owned host teardown revokes its grant.
    host::run("host_stop", &json!({"sessionID":SESSION}))?;
    let state = Arc::new(Mutex::new(State::new(start_source()?)));
    let tls = Arc::new(tls);
    let config = Arc::new(config);
    let active = Arc::new(AtomicUsize::new(0));
    for socket in listener.incoming() {
        let socket = socket?;
        if active.fetch_add(1, Ordering::SeqCst) >= 8 {
            active.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let (tls, state, config, active) =
            (tls.clone(), state.clone(), config.clone(), active.clone());
        std::thread::spawn(move || {
            let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
            let _ = socket.set_write_timeout(Some(Duration::from_secs(2)));
            if let Ok(connection) = ServerConnection::new(tls) {
                let _ = handle(StreamOwned::new(connection, socket), &config, &state);
            }
            active.fetch_sub(1, Ordering::SeqCst);
        });
    }
    Ok(json!({"ok":true}))
}
struct Request {
    method: String,
    path: String,
    token: String,
    body: Value,
}
fn request(reader: &mut impl BufRead) -> Result<Request, Error> {
    let mut bytes = Vec::new();
    loop {
        let mut line = Vec::new();
        reader
            .take(8193 - bytes.len() as u64)
            .read_until(b'\n', &mut line)?;
        if line.is_empty() || bytes.len() + line.len() > 8192 {
            return Err(Error::message("invalid_receiver_headers"));
        }
        let done = line == b"\r\n";
        bytes.extend(line);
        if done {
            break;
        }
    }
    let header =
        std::str::from_utf8(&bytes).map_err(|_| Error::message("invalid_receiver_headers"))?;
    let mut lines = header.split("\r\n");
    let parts = lines
        .next()
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>();
    if parts.len() != 3 || parts[2] != "HTTP/1.1" {
        return Err(Error::message("invalid_receiver_request"));
    }
    let (mut token, mut length, mut saw_length) = (String::new(), 0usize, false);
    for line in lines.filter(|l| !l.is_empty()) {
        let (key, value) = line
            .split_once(':')
            .ok_or_else(|| Error::message("invalid_receiver_headers"))?;
        if key.eq_ignore_ascii_case("transfer-encoding") || key.eq_ignore_ascii_case("origin") {
            return Err(Error::message("receiver_browser_requests_denied"));
        }
        if key.eq_ignore_ascii_case("authorization") {
            if !token.is_empty() {
                return Err(Error::message("duplicate_authorization"));
            }
            token = value.trim().strip_prefix("Bearer ").unwrap_or("").into();
        }
        if key.eq_ignore_ascii_case("content-length") {
            if saw_length {
                return Err(Error::message("duplicate_content_length"));
            }
            saw_length = true;
            length = value
                .trim()
                .parse()
                .map_err(|_| Error::message("invalid_receiver_length"))?;
        }
    }
    if length > MAX_BODY {
        return Err(Error::message("receiver_body_too_large"));
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    Ok(Request {
        method: parts[0].into(),
        path: parts[1].into(),
        token,
        body: if body.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&body)?
        },
    })
}
fn reply(stream: &mut Tls, status: u16, value: Value) -> Result<(), Error> {
    let body = value.to_string();
    write!(stream,"HTTP/1.1 {status} Response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",body.len())?;
    stream.flush()?;
    Ok(())
}
fn handle(stream: Tls, config: &Value, state: &Arc<Mutex<State>>) -> Result<(), Error> {
    let mut reader = BufReader::new(stream);
    let input = match request(&mut reader) {
        Ok(r) => r,
        Err(_) => {
            return reply(
                reader.get_mut(),
                400,
                json!({"ok":false,"error":"invalid_request"}),
            )
        }
    };
    let stream = reader.get_mut();
    if input.method == "GET" && input.path == "/identity" {
        return reply(stream, 200, json!({"ok":true,"version":1}));
    }
    if input.method == "GET" && input.path == "/agent" {
        let body = include_str!("../receiver-agent.md");
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",body.len())?;
        stream.flush()?;
        return Ok(());
    }
    if input.method == "GET"
        && input.path == "/client/nova-cast-linux-x64"
        && cfg!(all(target_os = "linux", target_arch = "x86_64"))
    {
        let mut binary = std::fs::File::open(std::env::current_exe()?)?;
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",binary.metadata()?.len())?;
        std::io::copy(&mut binary, stream)?;
        stream.flush()?;
        return Ok(());
    }
    if input.method == "POST" && input.path == "/claim" {
        let mut s = state.lock().unwrap();
        s.refresh()?;
        let v = s.claim(
            input.body["pairingCode"].as_str().unwrap_or(""),
            input.body["claimKey"].as_str().unwrap_or(""),
        );
        return reply(stream, if v["ok"] == true { 200 } else { 403 }, v);
    }
    let receiver = input.token == config["device"]["receiverToken"].as_str().unwrap_or("")
        && !input.token.is_empty();
    if input.method == "GET" && input.path == "/status" && receiver {
        let mut s = state.lock().unwrap();
        if !s.source_revoked {
            s.refresh()?;
        }
        if s.agent.is_none() && crate::connector::now_ms() > s.expires {
            s.rotate_code();
        }
        let pair = if s.agent.is_none() && s.ready {
            json!({"type":"nova-thin-receiver","version":1,"origin":config["device"]["origin"],"certificateSha256":config["device"]["certificateSha256"],"pairingCode":s.code,"agentInstructions":format!("{}/agent",config["device"]["origin"].as_str().unwrap_or("")),"instructions":"Ask which accessible computer should run Canvas unless already selected. Verify certificateSha256 before accessing this host. Read agentInstructions for native client setup, pairing and authoring. The display receives only audio/video."})
        } else {
            Value::Null
        };
        return reply(
            stream,
            200,
            json!({"ok":true,"ready":s.ready,"paired":s.agent.is_some(),"generation":s.generation,"pairing":pair}),
        );
    }
    if input.method == "GET" && input.path == "/stream" && receiver {
        let s = state.lock().unwrap();
        if !s.ready || s.agent.is_none() {
            return reply(stream, 409, json!({"ok":false,"error":"not_paired"}));
        }
        drop(s);
        return media(stream);
    }
    if input.method == "POST" && input.path == "/reset" && receiver {
        let mut s = state.lock().unwrap();
        s.agent = None;
        s.ready = false;
        s.generation += 1;
        // Revoke before exposing any new pairing. A failed revoke leaves the receiver blocked.
        let _ = local("host_status", &json!({"sessionID": SESSION}));
        let revoked = s.source_revoked
            || local("disconnect_canvas", &json!({"screenID":s.screen}))
                .as_ref()
                .is_ok_and(|v| v["ok"] == true);
        if !revoked {
            return reply(
                stream,
                503,
                json!({"ok":false,"error":"source_revoke_failed"}),
            );
        }
        s.source_revoked = true;
        host::run("host_stop", &json!({"sessionID":SESSION}))?;
        let source = start_source()?;
        s.screen = source.0;
        s.host_generation = source.1;
        s.source_revoked = false;
        s.rotate_code();
        s.ready = true;
        return reply(stream, 200, json!({"ok":true}));
    }
    if input.method == "POST" && input.path.starts_with("/control/") {
        let mut s = state.lock().unwrap();
        let valid = s.ready && s.agent.as_ref().is_some_and(|(_, t)| t == &input.token);
        if !valid {
            return reply(stream, 401, json!({"ok":false,"error":"unauthorized"}));
        }
        let name = input.path.trim_start_matches("/control/");
        if !crate::connector::CANVAS_COMMANDS.contains(&name) || name == "disconnect_canvas" {
            return reply(
                stream,
                400,
                json!({"ok":false,"error":"invalid_canvas_command"}),
            );
        }
        s.refresh()?;
        if !s.ready || !s.agent.as_ref().is_some_and(|(_, t)| t == &input.token) {
            return reply(
                stream,
                401,
                json!({"ok":false,"error":"source_changed_scan_new_qr"}),
            );
        }
        let mut args = input.body;
        if !args.is_object() {
            return reply(stream, 400, json!({"ok":false,"error":"invalid_arguments"}));
        }
        args["screenID"] = json!(s.screen);
        // Holding the generation lock makes disconnect wait for the current finite action.
        let value = local(name, &args)
            .unwrap_or_else(|_| json!({"ok":false,"error":"canvas_operation_failed"}));
        return reply(stream, 200, value);
    }
    reply(stream, 401, json!({"ok":false,"error":"unauthorized"}))
}
fn media(stream: &mut Tls) -> Result<(), Error> {
    let location = host::paths(SESSION)?;
    let mut socket = host::ipc::IpcStream::connect(&location)?;
    socket.set_read_timeout(Some(Duration::from_secs(5)))?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    socket.write_all(b"{\"command\":\"stream\"}\n")?;
    let mut media = BufReader::new(socket);
    let mut line = Vec::new();
    media.by_ref().take(16385).read_until(b'\n', &mut line)?;
    let admission: Value = serde_json::from_slice(&line)?;
    if line.len() > 16384 || admission["ok"] != true || admission["admitted"] != true {
        return reply(
            stream,
            503,
            json!({"ok":false,"error":"stream_unavailable"}),
        );
    }
    write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: video/webm\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n")?;
    let mut buf = [0; 16384];
    loop {
        let n = media.read(&mut buf)?;
        if n == 0 {
            break;
        }
        write!(stream, "{n:x}\r\n")?;
        stream.write_all(&buf[..n])?;
        stream.write_all(b"\r\n")?;
        stream.flush()?;
    }
    stream.write_all(b"0\r\n\r\n")?;
    stream.flush()?;
    Ok(())
}
fn pinned_client(qr: &Value) -> Result<reqwest::blocking::Client, Error> {
    let origin = text(qr, "origin")?;
    let url = url::Url::parse(origin).map_err(|_| Error::message("invalid_receiver_origin"))?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(Error::message("invalid_receiver_origin"));
    }
    // The unauthenticated handshake discloses no capabilities. Verify the scanned pin
    // before constructing the authenticated client with this exact trust anchor.
    let bootstrap = reqwest::blocking::Client::builder()
        .danger_accept_invalid_certs(true)
        .tls_info(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| Error::message("receiver_tls_failed"))?;
    let response = bootstrap
        .get(format!("{origin}/identity"))
        .send()
        .map_err(|_| Error::message("receiver_unreachable"))?;
    let cert = response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|t| t.peer_certificate())
        .ok_or_else(|| Error::message("receiver_certificate_missing"))?;
    if fingerprint(cert) != text(qr, "certificateSha256")? {
        return Err(Error::message("receiver_certificate_mismatch"));
    }
    reqwest::blocking::Client::builder()
        .tls_built_in_root_certs(false)
        .add_root_certificate(
            reqwest::Certificate::from_der(cert)
                .map_err(|_| Error::message("receiver_certificate_invalid"))?,
        )
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(100))
        .build()
        .map_err(|_| Error::message("receiver_tls_failed"))
}
fn client_path() -> PathBuf {
    dir().join("agent.json")
}
fn claim_client(args: Value) -> Result<Value, Error> {
    let qr = args.get("pairing").unwrap_or(&args);
    let client = pinned_client(qr)?;
    osutil::create_private_dir(&dir())?;
    let mut saved: Value = std::fs::read(client_path())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(json!({}));
    let same = saved["pairingCode"] == qr["pairingCode"] && saved["origin"] == qr["origin"];
    if !same {
        saved = qr.clone();
        saved["claimKey"] = json!(secret());
    }
    osutil::write_private(&client_path(), saved.to_string().as_bytes())?;
    let result: Value = client
        .post(format!("{}/claim", text(qr, "origin")?))
        .json(&json!({"pairingCode":qr["pairingCode"],"claimKey":saved["claimKey"]}))
        .send()
        .map_err(|_| Error::message("receiver_claim_failed"))?
        .json()
        .map_err(|_| Error::message("invalid_receiver_reply"))?;
    if result["ok"] != true {
        return Err(Error::message("receiver_claim_denied"));
    }
    saved["controlToken"] = result["controlToken"].clone();
    osutil::write_private(&client_path(), saved.to_string().as_bytes())?;
    Ok(
        json!({"ok":true,"origin":qr["origin"],"instructions":"Use receiver_control {name,args}; novel UI requires prepare_draft, private preview inspection, then publish_draft. Rendering runs in headless Chrome on the selected host."}),
    )
}
fn control_client(args: Value) -> Result<Value, Error> {
    let saved: Value = serde_json::from_slice(&std::fs::read(client_path())?)?;
    let client = pinned_client(&saved)?;
    let name = text(&args, "name")?;
    if !crate::connector::CANVAS_COMMANDS.contains(&name) || name == "disconnect_canvas" {
        return Err(Error::message("invalid_canvas_command"));
    }
    client
        .post(format!("{}/control/{name}", text(&saved, "origin")?))
        .bearer_auth(text(&saved, "controlToken")?)
        .json(&args.get("args").cloned().unwrap_or(json!({})))
        .send()
        .map_err(|_| Error::message("receiver_control_failed"))?
        .json()
        .map_err(|_| Error::message("invalid_receiver_reply"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_ambiguous_http_and_oversized_requests() {
        for raw in [
            "POST /claim HTTP/1.1\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n",
            "POST /claim HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n",
            "POST /claim HTTP/1.1\r\nContent-Length: 350001\r\n\r\n",
            "GET /status HTTP/1.1\r\nOrigin: https://evil.test\r\n\r\n",
        ] {
            assert!(request(&mut BufReader::new(raw.as_bytes())).is_err());
        }
    }
    #[test]
    fn source_recovery_retires_old_grant() {
        let mut s = State::new(("stream-test".into(), "generation-1".into()));
        let code = s.code.clone();
        s.claim(&code, &secret());
        s.adopt_status(&json!({"ok":true,"binding":{"screenID":"stream-test","hostGeneration":"generation-1"}}));
        assert!(s.agent.is_some());
        s.adopt_status(&json!({"ok":true,"binding":{"screenID":"stream-test","hostGeneration":"generation-2"}}));
        assert!(s.agent.is_none());
        assert_ne!(s.code, code);
        assert_eq!(s.generation, 2);
    }
    #[test]
    fn grant_is_idempotent_scoped_and_expires() {
        let mut s = State::new(("stream-test".into(), "generation-1".into()));
        let code = s.code.clone();
        let key = secret();
        let first = s.claim(&code, &key);
        assert_eq!(first["ok"], true);
        assert_eq!(first, s.claim(&code, &key));
        assert_eq!(s.claim(&code, &secret())["ok"], false);
        s.agent = None;
        s.rotate_code();
        assert_eq!(s.claim(&code, &key)["ok"], false);
        s.expires = 0;
        let code = s.code.clone();
        assert_eq!(s.claim(&code, &key)["ok"], false);
    }
}
