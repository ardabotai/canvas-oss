use super::cdp::{self, BindingReceiver, CdpSession};
use super::chrome::ChromeProcess;
use super::diagnose;
use super::protocol::HostConfig;
use super::surface::HostSurface;
use super::worker::Capture;
use crate::Error;
use serde_json::Value;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Health {
    pub audio_captured: u64,
    pub video_captured: u64,
    pub last_audio_frame_at: f64,
    pub last_video_frame_at: f64,
    pub now: f64,
}

pub struct ChromeCapture {
    chrome: Option<ChromeProcess>,
    capture: CdpSession,
    page: CdpSession,
    presentation: String,
    browser_mode: Arc<std::sync::atomic::AtomicBool>,
    surface: Option<HostSurface>,
    chunks: Mutex<Option<BindingReceiver>>,
    cpu_sample: Mutex<Option<(f64, f64)>>,
    deliver: Arc<dyn Fn(u64, String) + Send + Sync>,
}

impl ChromeCapture {
    fn pump(&self) {
        let Some(rx) = self.chunks.lock().unwrap().take() else {
            return;
        };
        let deliver = self.deliver.clone();
        thread::spawn(move || {
            while let Ok(payload) = rx.recv() {
                let value = payload
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
                    .or_else(|| {
                        if payload.is_object() {
                            Some(payload)
                        } else {
                            None
                        }
                    });
                let Some(value) = value else { continue };
                if let (Some(generation), Some(data)) =
                    (value["generation"].as_u64(), value["data"].as_str())
                {
                    deliver(generation, data.to_owned());
                }
            }
        });
    }
}

impl super::backchannel::EncoderControl for ChromeCapture {
    fn request_keyframe(&self, generation: u64) -> Result<(), Error> {
        self.capture.evaluate_arg(
            "(n) => globalThis.requestKeyFrame(n)",
            &serde_json::json!(generation),
        )?;
        Ok(())
    }

    fn set_video_bitrate(&self, generation: u64, bits_per_second: u64) -> Result<(), Error> {
        self.capture.evaluate_arg(
            "([n, bps]) => globalThis.setVideoBitrate(n, bps)",
            &serde_json::json!([generation, bits_per_second]),
        )?;
        Ok(())
    }
}

impl Capture for ChromeCapture {
    fn record(&self, generation: u64) -> Result<(), Error> {
        self.capture.evaluate_arg(
            "(n) => globalThis.startRecording(n)",
            &serde_json::json!(generation),
        )?;
        Ok(())
    }

    fn stop_recording(&self, generation: u64) -> Result<(), Error> {
        self.capture.evaluate_arg(
            "(n) => globalThis.stopRecording(n)",
            &serde_json::json!(generation),
        )?;
        Ok(())
    }

    fn health(&self) -> Result<Health, Error> {
        if self.page.url()? != self.presentation
            && !self.browser_mode.load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(Error::message("capture_target_lost"));
        }
        let result = self
            .capture
            .evaluate("() => ({ error: globalThis.captureError, ...globalThis.captureStats() })")?;
        if result["error"].is_string() {
            return Err(Error::message("capture_failed"));
        }
        Ok(Health {
            audio_captured: result["audioCaptured"].as_u64().unwrap_or(0),
            video_captured: result["videoCaptured"].as_u64().unwrap_or(0),
            last_audio_frame_at: result["lastAudioFrameAt"].as_f64().unwrap_or(0.0),
            last_video_frame_at: result["lastVideoFrameAt"].as_f64().unwrap_or(0.0),
            now: result["now"].as_f64().unwrap_or(0.0),
        })
    }

    fn rtc(&self, args: &Value) -> Result<Value, Error> {
        self.capture.evaluate_arg("async (args) => globalThis.rtcCommand ? await globalThis.rtcCommand(args) : {ok:false,error:'rtc_unsupported'}", args)
    }

    fn stream_metrics(&self) -> Result<Value, Error> {
        let mut metrics = self.capture.evaluate("() => globalThis.captureStats()")?;
        metrics["rendererMainThreadBusyPercent"] = Value::Null;
        // CDP TaskDuration is renderer main-thread work, not process/encoder CPU.
        let client = self.capture.client();
        let sid = self.capture.session();
        if client
            .send("Performance.enable", serde_json::json!({}), sid.as_deref())
            .is_ok()
        {
            if let Ok(report) = client.send(
                "Performance.getMetrics",
                serde_json::json!({}),
                sid.as_deref(),
            ) {
                let get = |name: &str| {
                    report["metrics"]
                        .as_array()?
                        .iter()
                        .find(|item| item["name"] == name)?["value"]
                        .as_f64()
                };
                if let (Some(now), Some(work)) = (get("Timestamp"), get("TaskDuration")) {
                    let mut previous = self.cpu_sample.lock().unwrap();
                    if let Some((then, before)) = *previous {
                        if now > then && work >= before {
                            metrics["rendererMainThreadBusyPercent"] =
                                serde_json::json!(
                                    ((work - before) / (now - then) * 100.0).clamp(0.0, 100.0)
                                );
                        }
                    }
                    *previous = Some((now, work));
                }
            }
        }
        Ok(metrics)
    }

    fn set_stream_profile(&self, profile: &str) -> Result<(), Error> {
        let accepted = self.capture.evaluate_arg(
            "(profile) => globalThis.setStreamProfile(profile)",
            &serde_json::json!(profile),
        )?;
        if accepted != true {
            return Err(Error::message("invalid_stream_profile"));
        }
        Ok(())
    }

    fn display_matches(&self, display: &serde_json::Value) -> Result<bool, Error> {
        let metrics = super::display::metrics(display)?;
        let mut actual = self.page.evaluate("() => ({width:innerWidth,height:innerHeight,screenWidth:screen.width,screenHeight:screen.height,deviceScaleFactor:devicePixelRatio,mobile:false})")?;
        let dpr = actual["deviceScaleFactor"].as_f64().unwrap_or(0.0);
        let expected = metrics["deviceScaleFactor"].as_f64().unwrap_or(1.0);
        if (dpr - expected).abs() > 0.00001 {
            return Ok(false);
        }
        // Chrome may round device scale through a float internally.
        actual["deviceScaleFactor"] = metrics["deviceScaleFactor"].clone();
        Ok(actual == metrics)
    }

    fn resize(&self, display: &serde_json::Value) -> Result<(u64, u64), Error> {
        let metrics = super::display::metrics(display)?;
        self.page.client().send(
            "Emulation.setDeviceMetricsOverride",
            metrics,
            self.page.session().as_deref(),
        )?;
        let stream = self
            .capture
            .evaluate_arg("(display) => globalThis.resizeCapture(display)", display)?;
        if !self.display_matches(display)? {
            return Err(Error::message("display_resize_mismatch"));
        }
        Ok((
            stream["width"]
                .as_u64()
                .ok_or_else(|| Error::message("invalid_stream_size"))?,
            stream["height"]
                .as_u64()
                .ok_or_else(|| Error::message("invalid_stream_size"))?,
        ))
    }

    fn take_surface(&mut self) -> Option<HostSurface> {
        self.surface.take()
    }

    fn invalidate(&mut self) {
        if let Some(surface) = &mut self.surface {
            surface.invalidate();
        }
    }

    fn close(&mut self) {
        if let Some(chrome) = self.chrome.take() {
            chrome.close();
        }
    }
}

pub fn open(
    config: &HostConfig,
    deliver: Arc<dyn Fn(u64, String) + Send + Sync>,
) -> Result<Box<dyn Capture>, Error> {
    let extension = super::chrome::extract_extension()?;
    let profile = super::chrome::temp_profile()?;
    let mut chrome = ChromeProcess::spawn(
        Path::new(&config.chrome),
        profile,
        extension.clone(),
        config.mode == "hidden",
        &config.url,
    )?;
    match attach(&mut chrome, config, deliver, &extension) {
        Ok(mut opened) => {
            opened.chrome = Some(chrome);
            opened.pump();
            Ok(Box::new(opened))
        }
        Err(error) => {
            chrome.close();
            Err(error)
        }
    }
}

fn attach(
    chrome: &mut ChromeProcess,
    config: &HostConfig,
    deliver: Arc<dyn Fn(u64, String) + Send + Sync>,
    extension: &Path,
) -> Result<ChromeCapture, Error> {
    let read = chrome
        .read
        .take()
        .ok_or_else(|| Error::message("host_start_failed"))?;
    let write = chrome
        .write
        .take()
        .ok_or_else(|| Error::message("host_start_failed"))?;
    let cdp = cdp::adopt_pipe(read, write).map_err(map_attach_error)?;
    let _ = cdp.send(
        "Target.setDiscoverTargets",
        serde_json::json!({ "discover": true }),
        None,
    );
    let extension_id = find_extension_id(&cdp, extension)
        .map_err(|e| capture_stage(e, "capture_extension_load_failed"))?;
    let (_, capture) = CdpSession::create_target(
        &cdp,
        &format!("chrome-extension://{extension_id}/capture.html"),
    )
    .map_err(|e| capture_stage(e, "capture_page_create_failed"))?;
    capture
        .wait_function(
            "() => typeof globalThis.startCapture === 'function'",
            Duration::from_secs(15),
        )
        .map_err(|e| capture_stage(e, "capture_page_ready_failed"))?;
    let href = url::Url::parse(&config.url)
        .map_err(|_| Error::message("invalid_presentation"))?
        .to_string();
    let (target_id, page) = attach_presentation_page(&cdp, &href)
        .map_err(|e| capture_stage(e, "capture_presentation_attach_failed"))?;
    super::recovery::install(&page, config)?;
    // Window bounds include browser chrome on some Chromium builds. Size the
    // owned presentation viewport explicitly so tab capture has no letterbox.
    page.client()
        .send(
            "Emulation.setDeviceMetricsOverride",
            serde_json::json!({
                "width":1920,"height":1080,"deviceScaleFactor":1,"mobile":false,
                "screenWidth":1920,"screenHeight":1080
            }),
            page.session().as_deref(),
        )
        .map_err(|e| capture_stage(e, "capture_viewport_init_failed"))?;
    let tab = wait_for_presentation_tab(&capture, &href, Duration::from_secs(15))
        .map_err(|e| capture_stage(e, "capture_tab_lookup_failed"))?;
    CdpSession::trigger_action(&cdp, &extension_id, &href)
        .map_err(|e| capture_stage(e, "capture_activation_failed"))?;
    let chunks = capture
        .add_binding("deliverChunk")
        .map_err(|e| capture_stage(e, "capture_bridge_binding_failed"))?;
    let source = capture
        .evaluate_arg("async (tabId) => {try {await globalThis.startCapture(tabId);return {ok:true};} catch(e) {return {ok:false,name:e?.name,stage:globalThis.captureStartupStage};}}", &tab["id"])
        .map_err(|e| capture_stage(e,"capture_source_failed"))?;
    if source["ok"] != true {
        return Err(Error::detailed(
            "host_operation_failed",
            serde_json::json!({"reason":source_failure(source["name"].as_str().unwrap_or(""),source["stage"].as_str().unwrap_or(""))}),
        ));
    }
    let browser_mode = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let surface = HostSurface::cdp(
        CdpSession::new(page.client(), page.session()),
        config.url.clone(),
        browser_mode.clone(),
        target_id,
    );
    Ok(ChromeCapture {
        chrome: None,
        capture,
        page,
        presentation: config.url.clone(),
        browser_mode,
        surface: Some(surface),
        chunks: Mutex::new(Some(chunks)),
        cpu_sample: Mutex::new(None),
        deliver,
    })
}

fn capture_stage(error: Error, reason: &'static str) -> Error {
    let error = map_attach_error(error);
    if error.to_string() == "host_operation_failed" {
        Error::detailed(
            "host_operation_failed",
            serde_json::json!({"reason":reason}),
        )
    } else {
        error
    }
}
fn source_failure(name: &str, stage: &str) -> &'static str {
    match name {
        "NotAllowedError" => "capture_source_not_allowed",
        "NotFoundError" => "capture_source_not_found",
        "NotReadableError" => "capture_source_not_readable",
        "OverconstrainedError" => "capture_source_constraints",
        _ => match stage {
            "stream_id" => "capture_stream_id_failed",
            "encoder" => "capture_encoder_start_failed",
            _ => "capture_source_failed",
        },
    }
}

fn map_attach_error(error: Error) -> Error {
    match error.to_string().as_str() {
        diagnose::CHROME_DEBUG_PIPE_TIMEOUT | diagnose::HOST_WORKER_TIMEOUT => {
            diagnose::pipe_timeout()
        }
        diagnose::EXTENSION_READY_TIMEOUT => Error::detailed(
            diagnose::HOST_WORKER_TIMEOUT,
            serde_json::json!({
                "reason": diagnose::APPLIANCE_PAGE_NEVER_LOADED,
                "timedOut": diagnose::TIMED_OUT_EXTENSION_READY,
            }),
        ),
        "capture_target_lost" => diagnose::navigation_timeout(),
        _ => diagnose::map_open_error(error),
    }
}

pub(crate) fn tabs_matching_presentation(tabs: &Value, href: &str) -> Vec<Value> {
    tabs.as_array()
        .unwrap_or(&Vec::new())
        .iter()
        .filter(|tab| tab["url"].as_str() == Some(href))
        .cloned()
        .collect()
}

pub(crate) fn select_presentation_tab(tabs: &Value, href: &str) -> Result<Value, Error> {
    let matches = tabs_matching_presentation(tabs, href);
    match matches.len() {
        1 => Ok(matches.into_iter().next().unwrap()),
        0 => Err(diagnose::navigation_timeout()),
        _ => Err(Error::message(diagnose::CAPTURE_TARGET_MISMATCH)),
    }
}

fn attach_presentation_page(
    cdp: &std::sync::Arc<cdp::Cdp>,
    href: &str,
) -> Result<(String, CdpSession), Error> {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        match find_presentation_target(cdp, href) {
            Ok(Some(found)) => return Ok(found),
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(error) => return Err(map_attach_error(error)),
        }
    }
    match CdpSession::create_target(cdp, href) {
        Ok((id, page)) => page
            .navigate(href)
            .map_err(map_attach_error)
            .map(|()| (id, page)),
        Err(error) => Err(map_attach_error(error)),
    }
}

fn find_presentation_target(
    cdp: &std::sync::Arc<cdp::Cdp>,
    href: &str,
) -> Result<Option<(String, CdpSession)>, Error> {
    for target in CdpSession::get_targets(cdp)? {
        if target["url"].as_str() == Some(href) {
            if let Some(target_id) = target["targetId"].as_str() {
                let attached = cdp.send(
                    "Target.attachToTarget",
                    serde_json::json!({"targetId": target_id, "flatten": true}),
                    None,
                )?;
                let session_id = attached["sessionId"].as_str().map(str::to_owned);
                let page = CdpSession::new(cdp.clone(), session_id);
                if page.url().ok().as_deref() == Some(href) {
                    return Ok(Some((target_id.to_owned(), page)));
                }
            }
        }
    }
    Ok(None)
}

fn wait_for_presentation_tab(
    capture: &CdpSession,
    href: &str,
    timeout: Duration,
) -> Result<Value, Error> {
    let deadline = Instant::now() + timeout;
    let mut last = serde_json::json!([]);
    while Instant::now() < deadline {
        last = capture
            .evaluate("() => chrome.tabs.query({})")
            .map_err(map_attach_error)?;
        match select_presentation_tab(&last, href) {
            Ok(tab) => return Ok(tab),
            Err(error) if error.to_string() == diagnose::CAPTURE_TARGET_MISMATCH => {
                return Err(error);
            }
            Err(_) => thread::sleep(Duration::from_millis(50)),
        }
    }
    select_presentation_tab(&last, href)
}

// --load-extension may finish before CDP attaches. Some platforms reject a
// second loadUnpacked call; a background-less extension has no page target to
// discover. Use Chrome's unpacked-extension registry and the exact owned path.
fn listed_extension_id(extensions: &Value, path: &Path) -> Option<String> {
    let expected = std::fs::canonicalize(path).ok()?;
    let mut matches = extensions.as_array()?.iter().filter_map(|entry| {
        if entry["enabled"] != true {
            return None;
        }
        let loaded = std::fs::canonicalize(entry["path"].as_str()?).ok()?;
        let id = entry["id"].as_str()?;
        (loaded == expected && id.len() == 32 && id.bytes().all(|c| (b'a'..=b'p').contains(&c)))
            .then(|| id.to_owned())
    });
    let first = matches.next()?;
    if matches.next().is_some() {
        None
    } else {
        Some(first)
    }
}
fn find_extension_id(cdp: &std::sync::Arc<cdp::Cdp>, path: &Path) -> Result<String, Error> {
    for attempt in 0..50 {
        if let Ok(value) = cdp.send("Extensions.getExtensions", serde_json::json!({}), None) {
            if let Some(id) = listed_extension_id(&value["extensions"], path) {
                return Ok(id);
            }
        }
        if attempt == 0 {
            if let Ok(id) = CdpSession::load_unpacked(cdp, &path.to_string_lossy()) {
                return Ok(id);
            }
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err(Error::message("capture_extension_load_failed"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extension_discovery_requires_unique_enabled_owned_path() {
        let owned = tempfile::tempdir().unwrap();
        let foreign = tempfile::tempdir().unwrap();
        let id = "abcdefghijklmnopabcdefghijklmnop";
        let entry =
            json!({"id":id,"name":"Canvas owned tab capture","path":owned.path(),"enabled":true});
        assert_eq!(
            listed_extension_id(&json!([entry.clone()]), owned.path()).as_deref(),
            Some(id)
        );
        let mut other = entry.clone();
        other["path"] = json!(foreign.path());
        assert!(listed_extension_id(&json!([other]), owned.path()).is_none());
        let mut disabled = entry.clone();
        disabled["enabled"] = json!(false);
        assert!(listed_extension_id(&json!([disabled]), owned.path()).is_none());
        assert!(listed_extension_id(&json!([entry.clone(), entry]), owned.path()).is_none());
    }

    #[test]
    fn source_failure_reports_only_bounded_categories() {
        assert_eq!(
            source_failure("NotReadableError", "media_stream"),
            "capture_source_not_readable"
        );
        assert_eq!(
            source_failure("private URL or page text", "private stage"),
            "capture_source_failed"
        );
        let error = capture_stage(
            Error::message("host_operation_failed"),
            "capture_activation_failed",
        );
        assert_eq!(
            error.extra().unwrap()["reason"],
            "capture_activation_failed"
        );
    }

    #[test]
    fn missing_appliance_tab_is_page_never_loaded() {
        let err =
            select_presentation_tab(&json!([]), "https://nova.ardabot.ai/appliance").unwrap_err();
        assert_eq!(err.to_string(), diagnose::APPLIANCE_PAGE_NEVER_LOADED);
        let extra = err.extra().unwrap();
        assert_eq!(extra["reason"], diagnose::APPLIANCE_PAGE_NEVER_LOADED);
        assert_eq!(extra["timedOut"], diagnose::TIMED_OUT_APPLIANCE_NAVIGATION);
    }

    #[test]
    fn wrong_or_duplicate_tabs_are_capture_target_mismatch() {
        let href = "https://nova.ardabot.ai/appliance";
        let only_blank = json!([{"id":1,"url":"about:blank","active":true}]);
        assert_eq!(
            select_presentation_tab(&only_blank, href)
                .unwrap_err()
                .to_string(),
            diagnose::APPLIANCE_PAGE_NEVER_LOADED
        );
        let two = json!([
            {"id":1,"url":href},
            {"id":2,"url":href}
        ]);
        assert_eq!(
            select_presentation_tab(&two, href).unwrap_err().to_string(),
            diagnose::CAPTURE_TARGET_MISMATCH
        );
        let one = json!([{"id":9,"url":href},{"id":3,"url":"about:blank"}]);
        assert_eq!(select_presentation_tab(&one, href).unwrap()["id"], 9);
    }
}
