use std::time::{Duration, Instant};

use serde_json::Value;

use crate::cast::discover::CastDevice;
use crate::cast::protocol::{
    CastChannel, CastConnection, Incoming, NS_CONNECTION, NS_HEARTBEAT, NS_NOVA, NS_RECEIVER,
    RECEIVER,
};
use crate::cast::watch::{evaluate_wait, should_hello, LaunchWatch, WaitOutcome};
use crate::error::Error;
use crate::lan::{is_cast_port, is_private_lan};
use crate::schema::is_app_id;

pub const PAIR_TIMEOUT: Duration = Duration::from_secs(90);
pub const START_DEADLINE: Duration = Duration::from_secs(15);
pub const HELLO_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct PairInfo {
    pub link: String,
}

pub struct LaunchSession {
    pub pair: PairInfo,
    connection: Option<CastConnection>,
    watch: LaunchWatch,
}

impl LaunchSession {
    #[cfg(test)]
    pub fn mock(link: String) -> Self {
        Self {
            pair: PairInfo { link },
            connection: None,
            watch: LaunchWatch::new("C7FCF205"),
        }
    }
    pub fn verify_ready(&mut self) -> Result<(), Error> {
        if let Some(conn) = self.connection.as_mut() {
            verify_channel(
                conn,
                &self.watch.app_id,
                Some(&self.watch),
                Duration::from_secs(5),
            )?;
        }
        Ok(())
    }
}

/// Read-only verification for a saved grant; never launches a replacement app.
pub fn verify_app(device: &CastDevice, app_id: &str) -> Result<(), Error> {
    if !is_private_lan(&device.host) || !is_cast_port(device.port) || !is_app_id(app_id) {
        return Err(Error::cast(
            "invalid_endpoint",
            "Rediscover the same selected Cast screen before reconnecting.",
        ));
    }
    let mut conn = CastConnection::connect(&device.host, device.port).map_err(channel_error)?;
    verify_channel(&mut conn, app_id, None, Duration::from_secs(5)).map(|_| ())
}

fn channel_error(_: Error) -> Error {
    Error::cast("device_unreachable", "The selected Cast device stopped responding. Check its power and LAN connection, then rediscover the same screen. The launch or render outcome is not confirmed.")
}

/// Require a response to this GET_STATUS, rather than accepting queued stale status.
fn verify_channel(
    conn: &mut impl CastChannel,
    app_id: &str,
    expected: Option<&LaunchWatch>,
    timeout: Duration,
) -> Result<LaunchWatch, Error> {
    let request_id = conn.get_status().map_err(channel_error)?;
    let began = Instant::now();
    while began.elapsed() < timeout {
        let Some(incoming) = conn
            .recv(timeout.saturating_sub(began.elapsed()))
            .map_err(channel_error)?
        else {
            continue;
        };
        if incoming.namespace == NS_HEARTBEAT && incoming.msg_type() == "PING" {
            conn.send_json(NS_HEARTBEAT, RECEIVER, &serde_json::json!({"type":"PONG"}))
                .map_err(channel_error)?;
        }
        if incoming.namespace == NS_RECEIVER && incoming.msg_type() == "LAUNCH_ERROR" {
            return Err(crate::cast::watch::launch_error(
                app_id,
                incoming.payload["reason"].as_str().unwrap_or("unknown"),
            ));
        }
        if incoming.namespace != NS_RECEIVER
            || incoming.msg_type() != "RECEIVER_STATUS"
            || incoming.payload["requestId"].as_u64() != Some(request_id)
        {
            continue;
        }
        let mut current = LaunchWatch::new(app_id);
        current.observe_receiver_status(&incoming.payload);
        if !current.ready()
            || expected.is_some_and(|old| {
                old.transport_id != current.transport_id || old.session_id != current.session_id
            })
        {
            return Err(crate::cast::watch::did_not_start(app_id, &current));
        }
        return Ok(current);
    }
    Err(Error::cast("device_unreachable", "The selected Cast device did not answer GET_STATUS. Check power and LAN access, then rediscover the same screen; a saved canvas is not receiver readiness."))
}

pub fn launch_app(device: &CastDevice, app_id: &str, ticket: &str) -> Result<LaunchSession, Error> {
    if !is_private_lan(&device.host) || !is_cast_port(device.port) {
        return Err(Error::cast(
            "invalid_endpoint",
            "Cast device is not a private IPv4 LAN endpoint on port 8009.",
        ));
    }
    if !is_app_id(app_id) {
        return Err(Error::cast(
            "receiver_unconfigured",
            "Hosted Canvas did not return a Cast receiver app ID. This deployment cannot launch the TV.",
        ));
    }
    if ticket.is_empty() {
        return Err(Error::cast(
            "missing_ticket",
            "Hosted Canvas did not return a launch ticket.",
        ));
    }
    let mut conn = CastConnection::connect(&device.host, device.port).map_err(channel_error)?;
    conn.get_status().map_err(channel_error)?;
    conn.launch(app_id).map_err(channel_error)?;
    let (pair, watch) = wait_for_pair(&mut conn, app_id, ticket, PAIR_TIMEOUT, START_DEADLINE)?;
    Ok(LaunchSession {
        pair,
        connection: Some(conn),
        watch,
    })
}

fn wait_for_pair(
    conn: &mut impl CastChannel,
    app_id: &str,
    ticket: &str,
    pair_timeout: Duration,
    start_deadline: Duration,
) -> Result<(PairInfo, LaunchWatch), Error> {
    let mut watch = LaunchWatch::new(app_id);
    let began = Instant::now();
    let mut last_ping = Instant::now();
    let mut last_hello: Option<Instant> = None;
    let mut paired: Option<PairInfo> = None;
    loop {
        let elapsed = began.elapsed();
        match evaluate_wait(
            &watch,
            paired.is_some(),
            elapsed.as_secs_f64(),
            pair_timeout.as_secs_f64(),
            start_deadline.as_secs_f64(),
        ) {
            Ok(WaitOutcome::Paired) => {
                let current = verify_channel(
                    conn,
                    app_id,
                    Some(&watch),
                    pair_timeout
                        .saturating_sub(elapsed)
                        .min(Duration::from_secs(5)),
                )?;
                return Ok((paired.unwrap(), current));
            }
            Ok(WaitOutcome::Continue) => {}
            Err(err) => return Err(err),
        }
        if last_ping.elapsed() >= Duration::from_secs(5) {
            conn.send_json(NS_HEARTBEAT, RECEIVER, &serde_json::json!({"type":"PING"}))
                .map_err(channel_error)?;
            last_ping = Instant::now();
        }
        if should_hello(
            watch.ready(),
            watch.transport_id.is_some(),
            paired.is_some(),
            last_hello.map(|at| at.elapsed()),
            HELLO_INTERVAL,
        ) {
            if let Some(transport) = watch.transport_id.clone() {
                conn.send_json(
                    NS_CONNECTION,
                    &transport,
                    &serde_json::json!({"type":"CONNECT","origin":{},"userAgent":"nova-cast"}),
                )
                .map_err(channel_error)?;
                conn.send_json(NS_NOVA, &transport, &serde_json::json!({"type":"hello"}))
                    .map_err(channel_error)?;
                last_hello = Some(Instant::now());
            }
        }
        let remaining = pair_timeout.saturating_sub(elapsed);
        if remaining.is_zero() {
            continue;
        }
        if let Some(incoming) = conn
            .recv(remaining.min(Duration::from_secs(1)))
            .map_err(channel_error)?
        {
            handle_incoming(conn, &mut watch, &mut paired, ticket, incoming)?;
        }
    }
}

fn handle_incoming(
    conn: &mut impl CastChannel,
    watch: &mut LaunchWatch,
    paired: &mut Option<PairInfo>,
    ticket: &str,
    incoming: Incoming,
) -> Result<(), Error> {
    match incoming.namespace.as_str() {
        NS_HEARTBEAT if incoming.msg_type() == "PING" => conn
            .send_json(NS_HEARTBEAT, RECEIVER, &serde_json::json!({"type":"PONG"}))
            .map_err(channel_error)?,
        NS_RECEIVER if incoming.msg_type() == "RECEIVER_STATUS" => {
            watch.observe_receiver_status(&incoming.payload);
            if !watch.pair_state {
                *paired = None;
            }
        }
        NS_RECEIVER if incoming.msg_type() == "LAUNCH_ERROR" => {
            watch.observe_launch_error(&incoming.payload);
        }
        NS_NOVA
            if watch.ready()
                && watch.transport_id.as_deref() == Some(incoming.source_id.as_str()) =>
        {
            watch.nova_message = true;
            handle_nova(conn, watch, paired, ticket, &incoming)?;
        }
        _ => {}
    }
    Ok(())
}

fn handle_nova(
    conn: &mut impl CastChannel,
    watch: &mut LaunchWatch,
    paired: &mut Option<PairInfo>,
    ticket: &str,
    incoming: &Incoming,
) -> Result<(), Error> {
    match incoming.msg_type() {
        "authorize" => {
            watch.authorize = true;
            if let Some(request_id) = incoming.payload.get("requestID").and_then(Value::as_str) {
                let dest = watch
                    .transport_id
                    .as_deref()
                    .unwrap_or(incoming.source_id.as_str());
                conn.send_json(NS_NOVA, dest, &serde_json::json!({"type":"authorized","requestID":request_id,"ticket":ticket})).map_err(channel_error)?;
            }
        }
        "state" => {
            if let Some(link) = incoming.pair_link() {
                watch.pair_state = true;
                *paired = Some(PairInfo {
                    link: link.to_string(),
                });
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::VecDeque;

    struct FakeChannel {
        incoming: VecDeque<Incoming>,
        response: Option<Value>,
        sent: Vec<Value>,
        disconnected: bool,
    }

    impl CastChannel for FakeChannel {
        fn recv(&mut self, _: Duration) -> Result<Option<Incoming>, Error> {
            if self.disconnected {
                return Err(Error::message("connection lost"));
            }
            Ok(self.incoming.pop_front())
        }
        fn send_json(
            &mut self,
            namespace: &str,
            destination: &str,
            payload: &Value,
        ) -> Result<(), Error> {
            self.sent
                .push(json!({"namespace":namespace,"destination":destination,"payload":payload}));
            Ok(())
        }
        fn get_status(&mut self) -> Result<u64, Error> {
            self.sent.push(json!({"type":"GET_STATUS","requestId":42}));
            if let Some(mut status) = self.response.take() {
                status["requestId"] = json!(42);
                self.incoming.push_back(receiver(status));
            }
            Ok(42)
        }
    }

    fn receiver(payload: Value) -> Incoming {
        Incoming {
            namespace: NS_RECEIVER.into(),
            source_id: RECEIVER.into(),
            payload,
        }
    }
    fn ready() -> Value {
        json!({"type":"RECEIVER_STATUS","status":{"applications":[{
            "appId":"C7FCF205","sessionId":"session-1","transportId":"web-1"
        }]}})
    }
    fn pair(source: &str) -> Incoming {
        Incoming {
            namespace: NS_NOVA.into(),
            source_id: source.into(),
            payload: json!({
                "type":"state","pair":{"link":"https://nova.test/agent#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}
            }),
        }
    }
    fn fake(messages: Vec<Incoming>, response: Option<Value>) -> FakeChannel {
        FakeChannel {
            incoming: messages.into(),
            response,
            sent: vec![],
            disconnected: false,
        }
    }
    fn wait(channel: &mut FakeChannel) -> Result<(PairInfo, LaunchWatch), Error> {
        wait_for_pair(
            channel,
            "C7FCF205",
            "test-ticket",
            Duration::from_secs(1),
            Duration::from_millis(500),
        )
    }

    #[test]
    fn pairing_requires_current_status_and_ready_session() {
        let mut channel = fake(vec![receiver(ready()), pair("web-1")], Some(ready()));
        let (_, watch) = wait(&mut channel).unwrap();
        assert!(watch.ready());
        assert!(channel
            .sent
            .iter()
            .any(|message| message["type"] == "GET_STATUS"));
        assert!(channel
            .sent
            .iter()
            .any(|message| message["payload"]["type"] == "hello"));
    }

    #[test]
    fn saved_status_rejects_backdrop_and_incomplete_session() {
        for status in [
            json!({"type":"RECEIVER_STATUS","status":{"applications":[]}}),
            json!({"type":"RECEIVER_STATUS","status":{"applications":[{"appId":"E8C28D3C","sessionId":"s","transportId":"t"}]}}),
            json!({"type":"RECEIVER_STATUS","status":{"applications":[{"appId":"C7FCF205","sessionId":"s"}]}}),
            json!({"type":"RECEIVER_STATUS","status":{"applications":[{"appId":"C7FCF205","transportId":"t"}]}}),
            json!({"type":"RECEIVER_STATUS","status":{"applications":[{"appId":"C7FCF205","sessionId":"","transportId":"t"}]}}),
        ] {
            let mut channel = fake(vec![], Some(status));
            assert_eq!(
                verify_channel(&mut channel, "C7FCF205", None, Duration::from_millis(20))
                    .unwrap_err()
                    .code(),
                Some("receiver_not_launched")
            );
            assert_eq!(channel.sent.len(), 1); // GET_STATUS only: no LAUNCH or takeover.
        }
    }

    #[test]
    fn stale_pair_without_status_or_from_old_transport_never_succeeds() {
        for messages in [
            vec![pair("web-1")],
            vec![receiver(ready()), pair("old-web")],
        ] {
            let mut channel = fake(messages, Some(ready()));
            assert!(wait_for_pair(
                &mut channel,
                "C7FCF205",
                "test-ticket",
                Duration::from_millis(20),
                Duration::from_millis(10)
            )
            .is_err());
        }
    }

    #[test]
    fn app_exit_after_pair_fails_fresh_status_check() {
        let backdrop = json!({"type":"RECEIVER_STATUS","status":{"applications":[]}});
        let mut channel = fake(
            vec![receiver(ready()), pair("web-1"), receiver(backdrop.clone())],
            Some(backdrop),
        );
        assert_eq!(
            wait(&mut channel).unwrap_err().code(),
            Some("receiver_not_launched")
        );
    }

    #[test]
    fn launch_error_after_pair_overrides_cached_pair() {
        let mut channel = fake(
            vec![
                receiver(ready()),
                pair("web-1"),
                receiver(json!({"type":"LAUNCH_ERROR","reason":"CANCELLED"})),
            ],
            Some(ready()),
        );
        assert_eq!(wait(&mut channel).unwrap_err().code(), Some("launch_error"));
    }

    #[test]
    fn stale_status_cannot_satisfy_a_new_get_status() {
        let mut old = ready();
        old["requestId"] = json!(1);
        let mut channel = fake(vec![receiver(old)], None);
        assert_eq!(
            verify_channel(&mut channel, "C7FCF205", None, Duration::from_millis(5))
                .unwrap_err()
                .code(),
            Some("device_unreachable")
        );
    }

    #[test]
    fn replaced_session_does_not_validate_original_pair() {
        let mut changed = ready();
        changed["status"]["applications"][0]["sessionId"] = json!("new-session");
        let mut channel = fake(vec![receiver(ready()), pair("web-1")], Some(changed));
        assert_eq!(
            wait(&mut channel).unwrap_err().code(),
            Some("receiver_not_launched")
        );
    }

    #[test]
    fn channel_disconnect_is_typed_and_actionable() {
        let mut channel = fake(vec![], None);
        channel.disconnected = true;
        let error = wait(&mut channel).unwrap_err();
        assert_eq!(error.code(), Some("device_unreachable"));
        assert!(error.to_string().contains("same screen"));
    }

    #[test]
    fn receiver_exit_clears_pair_and_transport_evidence() {
        let mut channel = fake(vec![], None);
        let mut watch = LaunchWatch::new("C7FCF205");
        let mut paired = None;
        for message in [
            receiver(ready()),
            pair("web-1"),
            receiver(json!({"type":"RECEIVER_STATUS","status":{"applications":[]}})),
        ] {
            handle_incoming(
                &mut channel,
                &mut watch,
                &mut paired,
                "test-ticket",
                message,
            )
            .unwrap();
        }
        assert!(!watch.started);
        assert!(!watch.ready());
        assert!(watch.transport_id.is_none());
        assert!(watch.session_id.is_none());
        assert!(!watch.pair_state);
        assert!(paired.is_none());
    }
}
