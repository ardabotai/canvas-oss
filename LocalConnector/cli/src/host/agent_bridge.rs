//! Transport for the selected screen's owned Chrome. No browser command allowlist.
//! Chrome's debugging pipe and capture extension remain owned by Canvas.
use super::cdp::{Cdp, CdpSession};
use crate::Error;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io,
    net::{Shutdown, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tungstenite::{
    accept_hdr,
    handshake::server::{ErrorResponse, Request, Response},
    Message,
};

pub struct Bridge {
    endpoint: String,
    active: Arc<AtomicBool>,
    sockets: Arc<Mutex<Vec<TcpStream>>>,
}
impl Bridge {
    pub fn start(page: &CdpSession, target: &str, presentation: &str) -> Result<Self, Error> {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        let path = format!("/{}", super::protocol::random_capability());
        let endpoint = format!("ws://{address}{path}");
        let active = Arc::new(AtomicBool::new(true));
        let sockets = Arc::new(Mutex::new(Vec::new()));
        let alive = active.clone();
        let connections = sockets.clone();
        let cdp = page.client();
        let target = target.to_owned();
        let presentation = presentation.to_owned();
        thread::spawn(move || {
            let count = Arc::new(AtomicUsize::new(0));
            while alive.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((socket, _)) => {
                        if count.fetch_add(1, Ordering::SeqCst) >= 4 {
                            count.fetch_sub(1, Ordering::SeqCst);
                            continue;
                        }
                        if let Ok(clone) = socket.try_clone() {
                            connections.lock().unwrap().push(clone);
                        }
                        let peer = socket.peer_addr().ok();
                        let connections = connections.clone();
                        let (cdp, target, presentation, path, alive, count) = (
                            cdp.clone(),
                            target.clone(),
                            presentation.clone(),
                            path.clone(),
                            alive.clone(),
                            count.clone(),
                        );
                        thread::spawn(move || {
                            serve(socket, &path, cdp, &target, &presentation, alive);
                            connections
                                .lock()
                                .unwrap()
                                .retain(|s| s.peer_addr().ok() != peer);
                            count.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(20))
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(Self {
            endpoint,
            active,
            sockets,
        })
    }
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }
    pub fn close(&self) {
        self.active.store(false, Ordering::SeqCst);
        for socket in self.sockets.lock().unwrap().drain(..) {
            let _ = socket.shutdown(Shutdown::Both);
        }
    }
}
impl Drop for Bridge {
    fn drop(&mut self) {
        self.close();
    }
}

fn valid_handshake(request: &Request, path: &str) -> bool {
    request.uri().path() == path
        && request.uri().query().is_none()
        && !request.headers().contains_key("origin")
}
struct Attachments {
    cdp: Arc<Cdp>,
    sessions: Arc<Mutex<HashSet<String>>>,
}
impl Drop for Attachments {
    fn drop(&mut self) {
        let sessions: Vec<_> = self.sessions.lock().unwrap().iter().cloned().collect();
        for session in sessions {
            let _ = self.cdp.send(
                "Target.detachFromTarget",
                json!({"sessionId":session}),
                None,
            );
        }
    }
}

// The handshake callback signature is fixed by tungstenite.
#[allow(clippy::result_large_err)]
fn serve(
    socket: TcpStream,
    path: &str,
    cdp: Arc<Cdp>,
    target: &str,
    presentation: &str,
    active: Arc<AtomicBool>,
) {
    let _ = socket.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = socket.set_write_timeout(Some(Duration::from_secs(3)));
    let mut ws = match accept_hdr(
        socket,
        |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
            if valid_handshake(request, path) {
                Ok(response)
            } else {
                Err(tungstenite::http::Response::builder()
                    .status(403)
                    .body(Some("Forbidden".into()))
                    .unwrap())
            }
        },
    ) {
        Ok(ws) => ws,
        Err(_) => return,
    };
    let _ = ws
        .get_mut()
        .set_read_timeout(Some(Duration::from_millis(10)));
    let sessions = Arc::new(Mutex::new(HashSet::new()));
    let events = cdp.subscribe_page_events("*".into(), sessions.clone());
    let _attachments = Attachments {
        cdp: cdp.clone(),
        sessions: sessions.clone(),
    };
    let (tx, rx) = std::sync::mpsc::sync_channel::<Value>(128);
    let inflight = Arc::new(AtomicUsize::new(0));
    while active.load(Ordering::SeqCst) {
        for value in rx.try_iter().take(64) {
            if ws.send(Message::Text(value.to_string().into())).is_err() {
                return;
            }
        }
        for _ in 0..64 {
            match events.rx.try_recv() {
                Ok(value) => {
                    if ws.send(Message::Text(value.to_string().into())).is_err() {
                        return;
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(_) => return,
            }
        }
        match ws.read() {
            Ok(Message::Text(message)) => {
                if message.len() > 1_000_000 {
                    break;
                }
                let Ok(request) = serde_json::from_str::<Value>(&message) else {
                    break;
                };
                if inflight.fetch_add(1, Ordering::SeqCst) >= 32 {
                    inflight.fetch_sub(1, Ordering::SeqCst);
                    break;
                }
                let (cdp, sessions, tx, inflight, target, presentation) = (
                    cdp.clone(),
                    sessions.clone(),
                    tx.clone(),
                    inflight.clone(),
                    target.to_owned(),
                    presentation.to_owned(),
                );
                thread::spawn(move || {
                    let result = proxy(&cdp, &target, &presentation, &sessions, &request);
                    let mut response = json!({"id":request["id"]});
                    if let Some(session) = request.get("sessionId") {
                        response["sessionId"] = session.clone();
                    }
                    match result {
                        Ok(value) => response["result"] = value,
                        Err(_) => {
                            response["error"] = json!({"code":-32000,"message":"Canvas screen scope denied or source unavailable"})
                        }
                    };
                    let _ = tx.try_send(response);
                    inflight.fetch_sub(1, Ordering::SeqCst);
                });
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(_) => break,
        }
    }
}

fn denied() -> Error {
    Error::message("agent_browser_screen_scope_denied")
}
fn proxy(
    cdp: &Arc<Cdp>,
    _target: &str,
    _presentation: &str,
    sessions: &Arc<Mutex<HashSet<String>>>,
    request: &Value,
) -> Result<Value, Error> {
    let method = request["method"].as_str().ok_or_else(denied)?;
    let mut params = request.get("params").cloned().unwrap_or(json!({}));
    let session = request["sessionId"].as_str();
    if session.is_some_and(|s| !sessions.lock().unwrap().contains(s)) {
        return Err(denied());
    }
    if method == "Page.captureScreenshot" && params.get("clip").is_none() {
        // The capture source can retain a larger compositor surface than its
        // CSS viewport. Default agent screenshots must show the same visible
        // layout, not that old 1080p surface. Explicit full/region clips remain
        // the caller's choice.
        let layout = cdp.send("Runtime.evaluate", json!({"expression":"({x:scrollX,y:scrollY,width:innerWidth,height:innerHeight,dpr:devicePixelRatio,screenWidth:screen.width,screenHeight:screen.height})","returnByValue":true}), session)?;
        let viewport = &layout["result"]["value"];
        cdp.send("Emulation.setDeviceMetricsOverride", json!({"width":viewport["width"],"height":viewport["height"],"deviceScaleFactor":viewport["dpr"],"screenWidth":viewport["screenWidth"],"screenHeight":viewport["screenHeight"],"mobile":false}), session)?;
        params["clip"] = json!({"x":viewport["x"],"y":viewport["y"],"width":viewport["width"],"height":viewport["height"],"scale":1});
    }
    let mut result = cdp.send(method, params.clone(), session)?;
    if method == "Target.attachToTarget" || method == "Target.attachToBrowserTarget" {
        if let Some(id) = result["sessionId"].as_str() {
            sessions.lock().unwrap().insert(id.into());
        }
    }
    if method == "Target.detachFromTarget" {
        if let Some(id) = params["sessionId"].as_str() {
            sessions.lock().unwrap().remove(id);
        }
    }
    // Hide Canvas's capture service from ordinary tab discovery. Full browser CDP
    // remains available; the endpoint itself belongs to this screen's Chrome.
    if method == "Target.getTargets" {
        if let Some(targets) = result["targetInfos"].as_array_mut() {
            targets.retain(|t| {
                !t["url"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with("chrome-extension://")
            });
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handshake_is_private_and_rejects_web_page_origins() {
        let request = Request::builder().uri("/secret").body(()).unwrap();
        assert!(valid_handshake(&request, "/secret"));
        assert!(!valid_handshake(&request, "/wrong"));
        let request = Request::builder()
            .uri("/secret")
            .header("Origin", "https://site.example")
            .body(())
            .unwrap();
        assert!(!valid_handshake(&request, "/secret"));
    }
    #[cfg(unix)]
    #[test]
    fn forwards_new_tabs_and_browser_commands_in_owned_chrome_but_not_foreign_sessions() {
        use std::{
            fs::File,
            io::{BufRead, BufReader, Write},
            os::{fd::OwnedFd, unix::net::UnixStream},
        };
        let (local, mut chrome) = UnixStream::pair().unwrap();
        let read: OwnedFd = local.try_clone().unwrap().into();
        let write: OwnedFd = local.into();
        let cdp = Cdp::attach(File::from(read), File::from(write)).unwrap();
        let chrome_worker = thread::spawn(move || {
            let mut reader = BufReader::new(chrome.try_clone().unwrap());
            for expected in [
                "Target.createTarget",
                "Browser.getWindowForTarget",
                "Target.attachToTarget",
                "Runtime.evaluate",
            ] {
                let mut bytes = Vec::new();
                reader.read_until(0, &mut bytes).unwrap();
                let req: Value = serde_json::from_slice(&bytes[..bytes.len() - 1]).unwrap();
                assert_eq!(req["method"], expected);
                let result = if expected == "Target.attachToTarget" {
                    json!({"sessionId":"ours"})
                } else {
                    json!({"forwarded":true})
                };
                chrome
                    .write_all(format!("{}\0", json!({"id":req["id"],"result":result})).as_bytes())
                    .unwrap();
            }
        });
        let sessions = Arc::new(Mutex::new(HashSet::new()));
        for request in [
            json!({"method":"Target.createTarget","params":{"url":"about:blank"}}),
            json!({"method":"Browser.getWindowForTarget"}),
            json!({"method":"Target.attachToTarget","params":{"targetId":"new-tab"}}),
            json!({"method":"Runtime.evaluate","sessionId":"ours","params":{"expression":"document.title"}}),
        ] {
            assert!(proxy(
                &cdp,
                "captured",
                "https://nova.ardabot.ai/appliance",
                &sessions,
                &request
            )
            .is_ok());
        }
        assert!(proxy(
            &cdp,
            "captured",
            "https://nova.ardabot.ai/appliance",
            &sessions,
            &json!({"method":"Runtime.evaluate","sessionId":"foreign"})
        )
        .is_err());
        chrome_worker.join().unwrap();
    }
}
