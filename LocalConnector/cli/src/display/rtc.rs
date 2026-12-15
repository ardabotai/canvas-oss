//! Optional native signaling bridge. SDP exists only in bounded in-memory replies.
//! Never pass bearer tokens, network clients or relay URLs into the capture page.
use super::*;
use std::sync::atomic::Ordering;
use std::time::Instant;

pub(super) fn enabled() -> bool {
    std::env::var("NOVA_DISPLAY_WEBRTC").as_deref() == Ok("1")
}
fn worker(
    config: &Value,
    action: &str,
    id: Option<&str>,
    sdp: Option<&str>,
    ice_config: Option<&Value>,
) -> Result<Value, Error> {
    let location = host::paths(text(config, "sessionID")?)?;
    host::worker::request(
        &location,
        &json!({"command":"rtc","action":action,"rtcID":id,"sdp":sdp,"iceServers":ice_config.and_then(|v| v.get("iceServers")),"iceTransportPolicy":ice_config.and_then(|v| v.get("iceTransportPolicy"))}),
        Duration::from_secs(7),
    )
}
pub(super) fn capable(config: &Value) -> bool {
    enabled()
        && worker(config, "capabilities", None, None, None)
            .is_ok_and(|v| v["ok"] == true && v["capable"] == true)
}
pub(super) struct Supervisor {
    ready: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Supervisor {
    pub(super) fn new(config: Value) -> Option<Self> {
        if !enabled() {
            return None;
        }
        let ready = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let (r, s) = (ready.clone(), stopped.clone());
        let thread = std::thread::spawn(move || run(config, r, s));
        Some(Self {
            ready,
            stopped,
            thread: Some(thread),
        })
    }
    pub(super) fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }
}
impl Drop for Supervisor {
    fn drop(&mut self) {
        self.ready.store(false, Ordering::SeqCst);
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
fn pause(stopped: &AtomicBool) {
    for _ in 0..5 {
        if stopped.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}
fn close(config: &Value, c: &Client, id: &str, reason: &str) {
    let _ = worker(config, "stop", Some(id), None, None);
    let _ = post(
        c,
        config,
        "hostToken",
        "/display/host/rtc/close",
        &json!({"rtcID":id,"reason":reason}),
    );
}
fn run(config: Value, ready: Arc<AtomicBool>, stopped: Arc<AtomicBool>) {
    let Ok(c) = client(Some(Duration::from_secs(5))) else {
        return;
    };
    let mut active: Option<String> = None;
    let mut stats_at = Instant::now();
    while !stopped.load(Ordering::SeqCst) {
        if !ready.load(Ordering::SeqCst) {
            if let Some(id) = active.take() {
                close(&config, &c, &id, "closed");
            }
            pause(&stopped);
            continue;
        }
        let polled = post(
            &c,
            &config,
            "hostToken",
            "/display/host/rtc/poll",
            &json!({}),
        );
        match polled {
            Ok(v) if v["ok"] == true => {
                let item = &v["result"];
                let id = item["rtcID"].as_str().unwrap_or("");
                match item["type"].as_str().unwrap_or("") {
                    "rtc_offer" => {
                        if let Some(previous) = active.take() {
                            close(&config, &c, &previous, "reconfigured");
                        }
                        let offer = apply_display(&c, &config, &item["display"])
                            .and_then(|()| worker(&config, "offer", Some(id), None, Some(item)));
                        let accepted = offer
                            .ok()
                            .filter(|v| v["ok"] == true)
                            .and_then(|v| v["sdp"].as_str().map(str::to_owned))
                            .and_then(|sdp| {
                                post(
                                    &c,
                                    &config,
                                    "hostToken",
                                    "/display/host/rtc/offer",
                                    &json!({"rtcID":id,"sdp":sdp}),
                                )
                                .ok()
                            })
                            .is_some_and(|v| v["ok"] == true);
                        if accepted {
                            active = Some(id.to_owned());
                            stats_at = Instant::now();
                        } else {
                            close(&config, &c, id, "failed");
                        }
                    }
                    "rtc_answer" if active.as_deref() == Some(id) => {
                        let ok = worker(&config, "answer", Some(id), item["sdp"].as_str(), None)
                            .is_ok_and(|v| v["ok"] == true);
                        if !ok {
                            active = None;
                            close(&config, &c, id, "failed");
                        }
                    }
                    "rtc_stop" if active.as_deref() == Some(id) => {
                        let _ = worker(&config, "stop", Some(id), None, None);
                        active = None;
                    }
                    _ => {}
                }
            }
            Ok(v) if unauthorized(&v) || v["error"]["code"] == "host_lease_lost" => {
                if let Some(id) = active.take() {
                    let _ = worker(&config, "stop", Some(&id), None, None);
                }
            }
            _ => {} // The capture has its own finite keepalive/negotiation deadline.
        }
        if stats_at.elapsed() >= Duration::from_secs(5) {
            stats_at = Instant::now();
            if let Some(id) = active.clone() {
                let observed = worker(&config, "stats", Some(&id), None, None);
                if let Ok(v) = observed {
                    if v["ok"] != true || !v["stats"].is_object() {
                        active = None;
                        close(&config, &c, &id, "failed");
                    } else if post(
                        &c,
                        &config,
                        "hostToken",
                        "/display/host/rtc/stats",
                        &json!({"rtcID":id,"stats":v["stats"]}),
                    )
                    .is_ok_and(|v| v["ok"] == true)
                    {
                        let _ = worker(&config, "touch", Some(&id), None, None);
                    }
                }
            }
        }
        pause(&stopped);
    }
    if let Some(id) = active {
        close(&config, &c, &id, "closed");
    }
}
