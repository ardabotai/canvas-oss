//! Read-only, evidence-based health. A successful probe is not a healthy screen.
use crate::{host, Error};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Read,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const PROTOCOL: u64 = 1;
const FRESH_MS: u64 = 15_000;

pub fn run(config: Option<&Value>, relay: Option<&Value>) -> Result<Value, Error> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut live = None;
    let mut historical = None;
    let mut page = None;
    if let Some(session) = config.and_then(|c| c["sessionID"].as_str()) {
        if let Ok(location) = host::protocol::paths(session) {
            live = host::worker::request(
                &location,
                &json!({"command":"status"}),
                Duration::from_secs(3),
            )
            .ok();
            if live.is_some() {
                page = host::worker::request(
                    &location,
                    &json!({"command":"health"}),
                    Duration::from_secs(3),
                )
                .ok()
                .filter(|v| v["ok"] == true)
                .map(|v| v["page"].clone());
            } else {
                historical = host::protocol::read_last_status(&location);
            }
        }
    }
    // The managed runner writes only bounded metadata here, never credentials or data.
    let feeds = (|| -> Option<Value> {
        let mut bytes = Vec::new();
        File::open(crate::store::default_state_dir().join("feeds/status.json"))
            .ok()?
            .take(262_145)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 262_144 {
            return None;
        }
        serde_json::from_slice(&bytes).ok()
    })();
    Ok(report(
        now,
        config.is_some(),
        live.as_ref(),
        historical.as_ref(),
        relay,
        page.as_ref(),
        feeds.as_ref(),
    ))
}

fn check(id: &str, status: &str, message: &str, action: &str, evidence: Value) -> Value {
    json!({"id":id,"status":status,"message":message,"action":action,"evidence":evidence})
}
fn age(now: u64, time: &Value) -> Option<u64> {
    time.as_u64()
        .filter(|t| *t > 0 && *t <= now)
        .map(|t| now - t)
}
fn finite(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
fn version(v: &Value) -> Value {
    v.as_str()
        .filter(|s| {
            s.len() <= 64
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-_+".contains(&c))
        })
        .map_or(Value::Null, |s| json!(s))
}

// RTC counters describe this sample, not progress between samples. Never copy the
// full relay payload: candidate addresses and SDP must not enter doctor output.
fn rtc_observation(v: &Value, bound: bool) -> Value {
    let sample_age = finite(&v["sampleAgeMs"]);
    let fresh = bound && sample_age.is_some_and(|a| a <= FRESH_MS as f64);
    let mut out = json!({"sampleAgeMs":sample_age,"fresh":fresh});
    for key in [
        "bytesSent",
        "bytesReceived",
        "framesEncoded",
        "framesDecoded",
        "framesRendered",
        "framesDropped",
        "audioPacketsReceived",
    ] {
        out[key] = if fresh {
            json!(v[key].as_u64())
        } else {
            Value::Null
        };
    }
    for key in ["localCandidateType", "remoteCandidateType"] {
        out[key] = if fresh {
            json!(v[key]
                .as_str()
                .filter(|s| matches!(*s, "host" | "srflx" | "prflx" | "relay")))
        } else {
            Value::Null
        };
    }
    out["candidateProtocol"] = if fresh {
        json!(v["candidateProtocol"]
            .as_str()
            .filter(|s| matches!(*s, "udp" | "tcp")))
    } else {
        Value::Null
    };
    out["state"] = if fresh {
        json!(v["state"]
            .as_str()
            .filter(|s| matches!(*s, "new" | "connecting" | "connected" | "failed" | "closed")))
    } else {
        Value::Null
    };
    out["firstFrameRendered"] = if fresh {
        json!(v["firstFrameRendered"].as_bool())
    } else {
        Value::Null
    };
    for key in ["currentRoundTripTimeMs", "jitterMs"] {
        out[key] = if fresh {
            json!(finite(&v[key]).filter(|n| *n <= 60000.0))
        } else {
            Value::Null
        };
    }
    out
}

pub fn report(
    now: u64,
    configured: bool,
    live: Option<&Value>,
    historical: Option<&Value>,
    relay: Option<&Value>,
    page: Option<&Value>,
    feeds: Option<&Value>,
) -> Value {
    let null = Value::Null;
    let h = live.unwrap_or(&null);
    let r = relay.filter(|r| r["ok"] == true).unwrap_or(&null);
    let p = page.unwrap_or(&null);
    let mut checks = vec![check(
        "configuration",
        if configured { "pass" } else { "fail" },
        if configured {
            "A saved display configuration is readable."
        } else {
            "No readable configuration for this selected screen."
        },
        "Select the intended --screen profile; connect it explicitly if it has never been paired.",
        json!({"configured":configured}),
    )];
    let state = h["state"].as_str().unwrap_or("unknown");
    let running = live.is_some() && matches!(state, "capturing" | "streaming");
    let state = if matches!(
        state,
        "starting" | "capturing" | "streaming" | "recovering" | "stopped" | "stopping" | "failed"
    ) {
        state
    } else {
        "unknown"
    };
    checks.push(check("renderer",if running{"pass"}else if configured{"fail"}else{"unknown"},if running{"The owned worker answered a live status request."}else{"No active renderer was confirmed."},"Inspect display-diagnostics for startup/capture failures; restart only with explicit rollout approval.",json!({"liveProbe":live.is_some(),"state":state,"historicalFailureAvailable":historical.is_some()})));
    let diagnostic = live.or(historical).unwrap_or(&null);
    // Stable known diagnosis only. Never echo an arbitrary renderer error/log string.
    let reason = diagnostic["reason"].as_str().filter(|s| {
        matches!(
            *s,
            "appliance_page_never_loaded"
                | "capture_target_mismatch"
                | "capture_stalled"
                | "capture_failed"
                | "capture_target_lost"
                | "capture_track_failed"
                | "capture_pipe_closed"
                | "capture_encoder_failed"
                | "capture_backpressure"
                | "host_worker_timeout"
                | "host_start_timeout"
        )
    });
    if let Some(reason) = reason {
        checks.push(check("startup_diagnosis","fail","The renderer recorded a known startup or capture failure.","Inspect the selected renderer's browser availability, capture extension and saved board; do not replace the live dashboard to test.",json!({"reason":reason,"historical":live.is_none(),"recoveryAttempts":diagnostic["recoveryAttempts"].as_u64()})));
    }
    checks.push(check("relay",if r.is_null(){"unknown"}else if r["ready"]==true{"pass"}else{"fail"},"Relay readiness is transport evidence only.","Check the selected renderer's outbound relay connection and lease without re-pairing the device.",json!({"reachable":!r.is_null(),"ready":r["ready"].as_bool(),"uploadConnected":r["streaming"].as_bool()})));
    let receiver = &r["receiver"];
    let protocols = [
        h["displayProtocol"].as_u64(),
        r["protocol"].as_u64(),
        receiver["protocol"].as_u64(),
    ];
    let receiver_fresh = r["receiverReportAgeMs"]
        .as_u64()
        .is_some_and(|a| a <= FRESH_MS);
    let mismatch = protocols[..2].iter().flatten().any(|v| *v != PROTOCOL)
        || (receiver_fresh && protocols[2].is_some_and(|v| v != PROTOCOL));
    let compatible = protocols.iter().all(Option::is_some) && !mismatch && receiver_fresh;
    checks.push(check("compatibility",if mismatch{"fail"}else if compatible{"pass"}else{"unknown"},"Compatibility is based on reported protocol versions, not matching product version strings.","Use matching renderer, relay and APK protocol builds. Legacy clients without reports remain unknown; upgrades require separate rollout approval.",json!({"expectedProtocol":PROTOCOL,"inspectingCliVersion":env!("CARGO_PKG_VERSION"),"rendererVersion":version(&h["rendererVersion"]),"rendererProtocol":protocols[0],"relayProtocol":protocols[1],"apkVersion":version(&receiver["appVersion"]),"apkVersionCode":receiver["appVersionCode"].as_u64(),"apkProtocol":protocols[2]})));
    let target = &r["targetDisplay"];
    let applied = &r["display"];
    let local = &h["display"];
    let dimensions = |d: &Value| host::display::metrics(d).is_ok();
    let comparable = dimensions(target)
        && dimensions(applied)
        && dimensions(local)
        && finite(&p["viewport"]["width"]).is_some()
        && finite(&p["viewport"]["height"]).is_some()
        && finite(&p["viewport"]["devicePixelRatio"]).is_some();
    let agrees = comparable
        && target == applied
        && applied == local
        && finite(&p["viewport"]["width"]) == finite(&target["container"]["width"])
        && finite(&p["viewport"]["height"]) == finite(&target["container"]["height"])
        && (finite(&p["viewport"]["devicePixelRatio"]).unwrap()
            - finite(&target["devicePixelRatio"]).unwrap())
        .abs()
            < 0.0001;
    checks.push(check("viewport",if !comparable{"unknown"}else if agrees{"pass"}else{"fail"},"Compare receiver target, relay acknowledgement, worker metrics and the owned page's actual CSS viewport.","Wait for a layout report after reconnect; if disagreement persists, inspect viewport application before changing dashboard layout.",json!({"agree":if comparable{Some(agrees)}else{None},"targetCss":if dimensions(target){target["container"].clone()}else{Value::Null},"actualCss":if comparable{json!({"width":p["viewport"]["width"],"height":p["viewport"]["height"]})}else{Value::Null}})));
    let paint = p["render"]["status"]
        .as_str()
        .filter(|s| matches!(*s, "paint" | "error" | "loading" | "pending"));
    checks.push(check("page_render",match paint{Some("paint") if p["private"]==false=>"pass",Some("error")=>"fail",_=>"unknown"},"A component paint receipt confirms a completed render, not continuous frame delivery.","Inspect the approved component's render errors privately; a capture counter alone does not establish content health.",json!({"receipt":paint,"receiptRevision":p["render"]["revision"].as_u64(),"visible":p["visible"].as_bool()})));
    if r["mediaTransport"] == "webrtc" {
        let rtc = &r["rtc"];
        let bound = rtc["protocol"] == 1
            && rtc["generation"].as_u64().is_some()
            && rtc["generation"].as_u64() == r["generation"].as_u64();
        let sender = rtc_observation(&rtc["host"], bound);
        let device = rtc_observation(&rtc["device"], bound);
        let failed = |v: &Value| matches!(v["state"].as_str(), Some("failed" | "closed"));
        checks.push(check("capture_freshness", if failed(&sender) {"warn"} else {"unknown"},
            "WebRTC is selected. Its counters are observations; a single encoded-frame count does not establish capture freshness. WebM encoder ages do not describe this transport.",
            "Compare consecutive RTC sender samples during a changing workload. Inspect RTC signaling and capture diagnostics if sender reports stop.",
            json!({"mediaTransport":"webrtc","attemptGenerationMatches":bound,"sender":sender,"encodedFrameAgeMs":Value::Null,"endToEndLatencyMs":Value::Null})));
        checks.push(check("receiver_rendering", if failed(&device) {"warn"} else {"unknown"},
            "WebRTC decoder counters and a first-frame receipt do not establish continuing rendering or physical panel visibility. HTTPS player counters are not evidence for the selected transport.",
            "Compare consecutive actual render-progress observations, or verify a changing workload on the authorized frame. Missing or stale RTC telemetry remains unknown.",
            json!({"mediaTransport":"webrtc","attemptGenerationMatches":bound,"receiver":device,"continuingRendering":Value::Null,"lastRenderProgressAgeMs":Value::Null,"physicalPanelVerified":false})));
    } else {
        let m = &h["streamMetrics"];
        let sample_age = age(now, &m["sampledAtUnixMs"]);
        let frame_age = finite(&m["lastEncodedFrameAgeMs"])
            .zip(sample_age)
            .map(|(a, b)| a + b as f64);
        let capture_state = if !running {
            "unknown"
        } else if frame_age.is_some_and(|a| a <= FRESH_MS as f64) {
            "pass"
        } else if frame_age.is_some() {
            "warn"
        } else {
            "unknown"
        };
        checks.push(check("capture_freshness",capture_state,"Encoder frame age is local capture evidence; unchanged static content can legitimately produce fewer frames.","Compare profile, static/animated workload and measured frame age. Inspect capture failure diagnostics if age grows while content should animate.",json!({"sampleAgeMs":sample_age,"encodedFrameAgeMs":frame_age,"videoEncoded":m["videoEncoded"].as_u64(),"queueDropped":m["videoDropped"].as_u64(),"endToEndLatencyMs":Value::Null})));
        let telemetry_age = r["receiverReportAgeMs"].as_u64();
        let progress_age = receiver["lastRenderProgressAgeMs"]
            .as_u64()
            .zip(telemetry_age)
            .map(|(a, b)| a.saturating_add(b));
        let fresh_receiver = telemetry_age.is_some_and(|a| a <= FRESH_MS);
        let render_state = if !fresh_receiver {
            "unknown"
        } else if receiver["playing"] == false {
            "warn"
        } else if progress_age.is_some_and(|a| a <= FRESH_MS) && r["streaming"] == true {
            "pass"
        } else if progress_age.is_some() {
            "warn"
        } else {
            "unknown"
        };
        checks.push(check("receiver_rendering",render_state,"Receiver decoder progress is reported by the APK; it does not prove panel visibility or source-data freshness.","If telemetry is absent, install a reporting APK only during approved rollout. For stalled progress inspect player reconnection and compare a changing test workload in isolation.",json!({"reportAgeMs":telemetry_age,"lastRenderProgressAgeMs":progress_age,"playing":receiver["playing"].as_bool(),"renderedFrames":receiver["renderedFrames"].as_u64(),"droppedFrames":receiver["droppedFrames"].as_u64(),"physicalPanelVerified":false})));
    }
    checks.push(check("recovery",if p["recovery"]["status"]=="restored"{"warn"}else{"unknown"},if p["recovery"]["status"]=="restored"{"The approved board was recovered; its data must be treated as stale until refreshed."}else{"No recovered-board freshness claim is available."},"Refresh managed data sources. A successful connection or paint receipt cannot make saved data current.",json!({"restored":p["recovery"]["status"]=="restored","savedAgeMs":age(now,&p["recovery"]["savedAt"])})));
    let f = feeds.filter(|f| f["schema"] == 1).unwrap_or(&null);
    let entries = f["feeds"].as_array();
    let runner_fresh =
        f["running"] == true && age(now, &f["updatedAt"]).is_some_and(|a| a <= 60_000);
    let mut fresh = 0;
    let mut stale = 0;
    let mut errors = 0;
    let mut unknown = 0;
    for feed in entries.into_iter().flatten().take(256) {
        let overdue =
            finite(&feed["nextAttemptAt"]).is_some_and(|t| t < now.saturating_sub(30_000) as f64);
        let ttl = feed["staleAfterMs"].as_u64().filter(|v| *v > 0);
        let fetched_age = age(now, &feed["fetchedAt"]);
        let observed_age = age(now, &feed["observedAt"]);
        let aged = fetched_age.zip(ttl).is_some_and(|(a, t)| a > t)
            || observed_age.zip(ttl).is_some_and(|(a, t)| a > t);
        if feed["status"] == "error" || feed["delivery"] == "error" {
            errors += 1;
        } else if !runner_fresh || overdue || aged || feed["status"] == "stale" {
            stale += 1;
        } else if ttl.is_some()
            && fetched_age.is_some()
            && observed_age.is_some()
            && feed["status"] == "fresh"
            && feed["delivery"] == "delivered"
            && feed["observationFreshness"] == "fresh"
        {
            fresh += 1;
        } else {
            unknown += 1;
        }
    }

    let feed_status = if entries.is_none() || fresh + stale + errors + unknown == 0 {
        "unknown"
    } else if errors > 0 {
        "fail"
    } else if stale > 0 {
        "warn"
    } else if unknown > 0 {
        "unknown"
    } else {
        "pass"
    };
    checks.push(check("managed_data",feed_status,"Managed-feed freshness covers only configured feeds; arbitrary page fetches and upstream observation times may be unknown.","Check the managed feed runner and its sanitized status, retry schedule and cache age. Repair provider access outside authored pages.",json!({"fresh":fresh,"stale":stale,"error":errors,"unknown":unknown,"statusAgeMs":age(now,&f["updatedAt"]),"unmanagedDataFreshness":"unknown"})));
    let health = if checks.iter().any(|c| c["status"] == "fail") {
        "unhealthy"
    } else if checks.iter().any(|c| c["status"] == "warn") {
        "degraded"
    } else if checks.iter().any(|c| c["status"] == "unknown") {
        "unknown"
    } else {
        "healthy"
    };
    json!({"ok":true,"schema":1,"health":health,"sampledAtUnixMs":now,"readOnly":true,"checks":checks})
}

#[cfg(test)]
mod tests {
    use super::*;
    fn status<'a>(v: &'a Value, id: &str) -> &'a Value {
        v["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == id)
            .unwrap()
    }
    fn rtc_relay() -> Value {
        json!({"ok":true,"ready":true,"generation":7,"mediaTransport":"webrtc","streaming":false,
            "rtc":{"protocol":1,"generation":7,"state":"connected",
                "host":{"state":"connected","sampleAgeMs":10,"framesEncoded":90,"bytesSent":4000},
                "device":{"state":"connected","sampleAgeMs":20,"firstFrameRendered":true,"framesRendered":null,"framesDecoded":89,"bytesReceived":3900,"localCandidateType":"host","remoteCandidateType":"host","candidateProtocol":"udp"}}})
    }
    #[test]
    fn rtc_ignores_mixed_old_https_counters() {
        let mut relay = rtc_relay();
        relay["receiverReportAgeMs"] = json!(1);
        relay["receiver"] =
            json!({"playing":false,"renderedFrames":100,"lastRenderProgressAgeMs":90000});
        let host = json!({"state":"capturing","streamMetrics":{"sampledAtUnixMs":1,"lastEncodedFrameAgeMs":90000}});
        let r = report(100000, true, Some(&host), None, Some(&relay), None, None);
        assert_eq!(status(&r, "receiver_rendering")["status"], "unknown");
        assert_eq!(status(&r, "capture_freshness")["status"], "unknown");
        assert!(status(&r, "capture_freshness")["evidence"]["encodedFrameAgeMs"].is_null());
        assert_eq!(
            status(&r, "receiver_rendering")["evidence"]["receiver"]["framesDecoded"],
            89
        );
    }
    #[test]
    fn rtc_first_frame_and_decode_counts_do_not_prove_continuing_rendering() {
        let mut relay = rtc_relay();
        relay["rtc"]["device"]["framesRendered"] = json!(88);
        let r = report(100000, true, None, None, Some(&relay), None, None);
        let check = status(&r, "receiver_rendering");
        assert_eq!(check["status"], "unknown");
        assert_eq!(check["evidence"]["receiver"]["firstFrameRendered"], true);
        assert!(check["evidence"]["continuingRendering"].is_null());
        assert_eq!(check["evidence"]["physicalPanelVerified"], false);
        assert_eq!(status(&r, "compatibility")["status"], "unknown");
    }
    #[test]
    fn stale_or_wrong_generation_rtc_observations_remain_unknown() {
        for wrong_generation in [false, true] {
            let mut relay = rtc_relay();
            if wrong_generation {
                relay["rtc"]["generation"] = json!(6);
            } else {
                relay["rtc"]["host"]["sampleAgeMs"] = json!(16000);
                relay["rtc"]["device"]["sampleAgeMs"] = json!(16000);
            }
            let r = report(100000, true, None, None, Some(&relay), None, None);
            assert_eq!(status(&r, "receiver_rendering")["status"], "unknown");
            assert_eq!(status(&r, "capture_freshness")["status"], "unknown");
            assert_eq!(
                status(&r, "receiver_rendering")["evidence"]["receiver"]["fresh"],
                false
            );
            assert!(
                status(&r, "receiver_rendering")["evidence"]["receiver"]["framesDecoded"].is_null()
            );
        }
    }
    #[test]
    fn rtc_evidence_is_allowlisted_and_failed_reports_are_actionable() {
        let mut relay = rtc_relay();
        relay["rtc"]["device"]["state"] = json!("failed");
        relay["rtc"]["device"]["sdp"] = json!("secret-sdp");
        relay["rtc"]["device"]["remoteCandidateType"] = json!("secret-address");
        let r = report(100000, true, None, None, Some(&relay), None, None);
        assert_eq!(status(&r, "receiver_rendering")["status"], "warn");
        assert!(!r.to_string().contains("secret"));
    }
    #[test]
    fn missing_observations_stay_unknown() {
        let r = report(100_000, true, None, None, None, None, None);
        assert_eq!(status(&r, "compatibility")["status"], "unknown");
        assert_eq!(status(&r, "receiver_rendering")["status"], "unknown");
        assert_eq!(status(&r, "managed_data")["status"], "unknown");
        assert_ne!(r["health"], "healthy");
    }
    #[test]
    fn connected_is_not_rendered_and_historical_is_not_live() {
        let old = json!({"state":"streaming","videoCaptured":900,"reason":"capture_stalled"});
        let relay = json!({"ok":true,"ready":true,"streaming":true});
        let r = report(100_000, true, None, Some(&old), Some(&relay), None, None);
        assert_eq!(status(&r, "renderer")["status"], "fail");
        assert_eq!(status(&r, "receiver_rendering")["status"], "unknown");
        assert_eq!(
            status(&r, "startup_diagnosis")["evidence"]["historical"],
            true
        );
    }
    #[test]
    fn incompatible_protocol_and_stale_decoder_are_not_healthy() {
        let host = json!({"state":"streaming","displayProtocol":1});
        let relay = json!({"ok":true,"ready":true,"protocol":1,"receiverReportAgeMs":20000,"receiver":{"protocol":2,"playing":true,"renderedFrames":90,"lastRenderProgressAgeMs":10}});
        let r = report(100_000, true, Some(&host), None, Some(&relay), None, None);
        assert_eq!(status(&r, "compatibility")["status"], "unknown");
        assert_eq!(status(&r, "receiver_rendering")["status"], "unknown");
    }
    #[test]
    fn frame_age_includes_time_since_metrics_sample() {
        let h = json!({"state":"capturing","streamMetrics":{"sampledAtUnixMs":80000,"lastEncodedFrameAgeMs":5,"videoEncoded":20}});
        let r = report(100_000, true, Some(&h), None, None, None, None);
        assert_eq!(
            status(&r, "capture_freshness")["evidence"]["encodedFrameAgeMs"],
            20005.0
        );
        assert_eq!(status(&r, "capture_freshness")["status"], "warn");
    }
    #[test]
    fn data_ages_while_runner_is_down() {
        let f = json!({"schema":1,"updatedAt":1000,"feeds":[{"status":"fresh","delivery":"delivered","fetchedAt":1000,"staleAfterMs":10000,"nextAttemptAt":2000}]});
        let r = report(100_000, true, None, None, None, None, Some(&f));
        assert_eq!(status(&r, "managed_data")["status"], "warn");
    }
    #[test]
    fn reports_never_echo_payloads_errors_or_secrets() {
        let v = json!({"state":"capturing","reason":"secretToken","rendererVersion":"https://secret/path","feeds":[{"status":"error","error":"secretToken","data":{"secret":"secretToken"}}],"schema":1});
        let r = report(100_000, true, Some(&v), None, Some(&v), Some(&v), Some(&v)).to_string();
        assert!(!r.contains("secretToken"));
        assert!(!r.contains("https://secret"));
    }
    #[test]
    fn viewport_checks_actual_owned_page_not_only_acknowledgement() {
        let d = json!({"container":{"width":800,"height":600},"viewport":{"width":800,"height":600},"screen":{"width":800,"height":600},"devicePixelRatio":1,"suggestedBackingStore":{"width":800,"height":600},"physicalDpi":null});
        let h = json!({"state":"streaming","display":d});
        let r = json!({"ok":true,"display":d,"targetDisplay":d});
        let mut p = json!({"viewport":{"width":800.0,"height":600.0,"devicePixelRatio":1.0}});
        assert_eq!(
            status(
                &report(100_000, true, Some(&h), None, Some(&r), Some(&p), None),
                "viewport"
            )["status"],
            "pass"
        );
        p["viewport"]["height"] = json!(720);
        assert_eq!(
            status(
                &report(100_000, true, Some(&h), None, Some(&r), Some(&p), None),
                "viewport"
            )["status"],
            "fail"
        );
    }
    #[test]
    fn fresh_receiver_progress_requires_an_active_upload() {
        let mut r = json!({"ok":true,"streaming":true,"receiverReportAgeMs":100,"receiver":{"playing":true,"lastRenderProgressAgeMs":20,"renderedFrames":8}});
        assert_eq!(
            status(
                &report(100_000, true, None, None, Some(&r), None, None),
                "receiver_rendering"
            )["status"],
            "pass"
        );
        r["streaming"] = json!(false);
        assert_eq!(
            status(
                &report(100_000, true, None, None, Some(&r), None, None),
                "receiver_rendering"
            )["status"],
            "warn"
        );
    }
    #[test]
    fn fetched_data_with_unknown_observation_time_is_not_proven_fresh() {
        let f = json!({"schema":1,"running":true,"updatedAt":99999,"feeds":[{"status":"fresh","delivery":"delivered","fetchedAt":99999,"staleAfterMs":10000,"nextAttemptAt":110000,"observationFreshness":"unknown"}]});
        assert_eq!(
            status(
                &report(100_000, true, None, None, None, None, Some(&f)),
                "managed_data"
            )["status"],
            "unknown"
        );
    }
    #[test]
    fn upstream_observation_age_is_recomputed_even_with_recent_fetch() {
        let mut f = json!({"schema":1,"running":true,"updatedAt":100000,"feeds":[{"status":"fresh","delivery":"delivered","fetchedAt":100000,"observedAt":91000,"staleAfterMs":10000,"nextAttemptAt":110000,"observationFreshness":"fresh"}]});
        assert_eq!(
            status(
                &report(102000, true, None, None, None, None, Some(&f)),
                "managed_data"
            )["status"],
            "warn"
        );
        for invalid in [Value::Null, json!(103000), json!("recent")] {
            f["feeds"][0]["observedAt"] = invalid;
            assert_eq!(
                status(
                    &report(102000, true, None, None, None, None, Some(&f)),
                    "managed_data"
                )["status"],
                "unknown"
            );
        }
        f["feeds"][0]["delivery"] = json!("error");
        assert_eq!(
            status(
                &report(102000, true, None, None, None, None, Some(&f)),
                "managed_data"
            )["status"],
            "fail"
        );
    }
    #[test]
    fn private_preview_paint_does_not_establish_approved_page_health() {
        let mut p = json!({"private":true,"render":{"status":"paint","revision":3}});
        assert_eq!(
            status(
                &report(100000, true, None, None, None, Some(&p), None),
                "page_render"
            )["status"],
            "unknown"
        );
        p["private"] = json!(false);
        assert_eq!(
            status(
                &report(100000, true, None, None, None, Some(&p), None),
                "page_render"
            )["status"],
            "pass"
        );
    }
    #[test]
    fn fresh_protocol_mismatch_fails_and_expired_match_stays_unknown() {
        let h = json!({"state":"streaming","displayProtocol":1});
        let mut r =
            json!({"ok":true,"protocol":1,"receiverReportAgeMs":2,"receiver":{"protocol":2}});
        assert_eq!(
            status(
                &report(100000, true, Some(&h), None, Some(&r), None, None),
                "compatibility"
            )["status"],
            "fail"
        );
        r["receiver"]["protocol"] = json!(1);
        r["receiverReportAgeMs"] = json!(20000);
        assert_eq!(
            status(
                &report(100000, true, Some(&h), None, Some(&r), None, None),
                "compatibility"
            )["status"],
            "unknown"
        );
    }
}
