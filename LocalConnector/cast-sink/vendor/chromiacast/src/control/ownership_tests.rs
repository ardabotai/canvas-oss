//! Nova ownership regressions against the real framed control loop. No LAN/TLS.
use super::*;
use tokio::io::{DuplexStream, ReadHalf, WriteHalf};

struct Peer {
    reader: FramedReader<ReadHalf<DuplexStream>>,
    writer: FramedWriter<WriteHalf<DuplexStream>>,
    events: broadcast::Receiver<ControlEvent>,
}

fn fixture() -> (CastConnection, Peer) {
    let (client, server) = tokio::io::duplex(65536);
    let (client_read, client_write) = io::split(client);
    let (server_read, server_write) = io::split(server);
    let (command_sender, command_receiver) = mpsc::channel(16);
    let (event_sender, events) = broadcast::channel(64);
    let task = tokio::spawn(control_loop(
        FramedReader::new(client_read),
        FramedWriter::new(client_write),
        command_receiver,
        event_sender.clone(),
    ));
    (
        CastConnection {
            command_sender,
            event_sender,
            remote_address: "127.0.0.1:8009".parse().unwrap(),
            device_identity: None,
            task,
        },
        Peer {
            reader: FramedReader::new(server_read),
            writer: FramedWriter::new(server_write),
            events,
        },
    )
}

fn app(session: &str, transport: &str) -> Value {
    serde_json::json!({"appId": APP_MIRRORING, "sessionId": session, "transportId": transport})
}

fn status(request: Option<u32>, applications: Vec<Value>) -> Value {
    let mut value =
        serde_json::json!({"type": "RECEIVER_STATUS", "status": {"applications": applications}});
    if let Some(request) = request {
        value["requestId"] = request.into();
    }
    value
}

impl Peer {
    async fn send(&mut self, value: Value) {
        write_json_message(
            &mut self.writer,
            RECEIVER_ID,
            SENDER_ID,
            NS_RECEIVER,
            &value,
        )
        .await
        .unwrap();
    }

    async fn observe(&mut self, applications: Vec<Value>) {
        // Prior launch events are already published before CONNECT is emitted.
        while self.events.try_recv().is_ok() {}
        self.send(status(None, applications)).await;
        loop {
            if matches!(
                self.events.recv().await.unwrap(),
                ControlEvent::ReceiverStatus(_)
            ) {
                break;
            }
        }
    }

    async fn read(&mut self, expected: &str) -> Value {
        let message = timeout(Duration::from_secs(2), self.reader.read_message())
            .await
            .unwrap()
            .unwrap();
        let Payload::String(payload) = message.payload else {
            panic!("expected JSON")
        };
        let value: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(value["type"], expected);
        value
    }

    async fn launch(&mut self, connection: &CastConnection, applications: Vec<Value>) -> CastApp {
        let (result, ()) = tokio::join!(connection.launch(APP_MIRRORING), async {
            let request = self.read("LAUNCH").await;
            self.send(status(json_u32(&request, "requestId"), applications))
                .await;
            self.read("CONNECT").await;
        });
        result.unwrap()
    }

    async fn finish(mut self, connection: CastConnection, drop_handle: bool) -> Vec<String> {
        // Dropping the actual public handle drops its only command sender. The
        // detached control task must take precisely the same ownership path as Close.
        let close = tokio::spawn(async move {
            if drop_handle {
                drop(connection);
            } else {
                connection.close().await.unwrap();
            }
        });
        let mut stops = Vec::new();
        loop {
            let message = timeout(Duration::from_secs(2), self.reader.read_message())
                .await
                .unwrap()
                .unwrap();
            let Payload::String(payload) = message.payload else {
                panic!("expected JSON")
            };
            let value: Value = serde_json::from_str(&payload).unwrap();
            if value["type"] == "STOP" {
                assert_eq!(message.destination_id, RECEIVER_ID);
                stops.push(value["sessionId"].as_str().unwrap().to_owned());
            }
            if value["type"] == "CLOSE" && message.destination_id == RECEIVER_ID {
                break;
            }
        }
        close.await.unwrap();
        while !matches!(
            self.events.recv().await.unwrap(),
            ControlEvent::Closed(ControlCloseReason::Requested)
        ) {}
        stops
    }
}

#[tokio::test]
async fn busy_foreign_status_then_close_or_drop_never_stops_foreign() {
    for drop_handle in [false, true] {
        let (connection, mut peer) = fixture();
        let (result, ()) = tokio::join!(connection.status(), async {
            let request = peer.read("GET_STATUS").await;
            peer.send(status(
                json_u32(&request, "requestId"),
                vec![app("foreign", "foreign-route")],
            ))
            .await;
        });
        assert_eq!(result.unwrap().applications()[0].session_id(), "foreign");
        assert!(peer.finish(connection, drop_handle).await.is_empty());
    }
}

#[tokio::test]
async fn failed_launch_then_close_or_drop_never_stops_foreign() {
    for drop_handle in [false, true] {
        let (connection, mut peer) = fixture();
        peer.observe(vec![app("foreign", "foreign-route")]).await;
        let (result, ()) = tokio::join!(connection.launch(APP_MIRRORING), async {
            let request = peer.read("LAUNCH").await;
            peer.send(serde_json::json!({"type":"LAUNCH_ERROR", "requestId":request["requestId"], "reason":"busy"})).await;
        });
        assert!(matches!(result, Err(Error::AppLaunchFailed(_))));
        assert!(peer.finish(connection, drop_handle).await.is_empty());
    }
}

#[tokio::test]
async fn successful_launch_then_close_or_drop_stops_only_owned_session() {
    for drop_handle in [false, true] {
        let (connection, mut peer) = fixture();
        peer.observe(vec![app("foreign", "foreign-route")]).await;
        peer.launch(
            &connection,
            vec![app("ours", "our-route"), app("foreign", "foreign-route")],
        )
        .await;
        assert_eq!(peer.finish(connection, drop_handle).await, ["ours"]);
    }
}

#[tokio::test]
async fn replacement_or_disappearance_revokes_ownership_on_close_and_drop() {
    for drop_handle in [false, true] {
        for replacement in [
            vec![],
            vec![app("replacement", "new-route")],
            vec![app("replacement", "our-route")],
        ] {
            let (connection, mut peer) = fixture();
            let ours = peer
                .launch(&connection, vec![app("ours", "our-route")])
                .await;
            peer.observe(replacement).await;
            // Even the adapter's explicit stale stop must not close a reused route.
            connection.stop(&ours).await.unwrap();
            assert!(peer.finish(connection, drop_handle).await.is_empty());
        }
    }
}

#[tokio::test]
async fn explicit_stop_removes_owned_session_before_close_or_drop() {
    for drop_handle in [false, true] {
        let (connection, mut peer) = fixture();
        let ours = peer
            .launch(&connection, vec![app("ours", "our-route")])
            .await;
        let (result, ()) = tokio::join!(connection.stop(&ours), async {
            peer.read("CLOSE").await;
            let request = peer.read("STOP").await;
            assert_eq!(request["sessionId"], "ours");
            // A delayed status still listing us must not restore ownership.
            peer.send(status(
                json_u32(&request, "requestId"),
                vec![app("ours", "our-route"), app("foreign", "foreign-route")],
            ))
            .await;
        });
        result.unwrap();
        connection.stop(&ours).await.unwrap();
        assert!(peer.finish(connection, drop_handle).await.is_empty());
    }
}

#[tokio::test]
async fn correlated_launch_cannot_adopt_an_observed_foreign_session() {
    let (connection, mut peer) = fixture();
    peer.observe(vec![app("foreign", "foreign-route")]).await;
    let (result, ()) = tokio::join!(connection.launch(APP_MIRRORING), async {
        let request = peer.read("LAUNCH").await;
        peer.send(status(
            json_u32(&request, "requestId"),
            vec![app("foreign", "foreign-route")],
        ))
        .await;
    });
    assert!(matches!(result, Err(Error::AppLaunchFailed(_))));
    assert!(peer.finish(connection, false).await.is_empty());
}

#[tokio::test]
async fn uncorrelated_or_sessionless_status_cannot_establish_ownership() {
    for request_id in [None, Some(999), Some(1)] {
        let (connection, mut peer) = fixture();
        let (response_sender, mut response_receiver) = oneshot::channel();
        connection
            .command_sender
            .send(ControlCommand::ReceiverRequest {
                operation: ReceiverOperation::Launch {
                    app_id: APP_MIRRORING.into(),
                },
                payload: None,
                response_sender,
            })
            .await
            .unwrap();
        peer.read("LAUNCH").await;
        let reported = if request_id == Some(1) {
            app("", "foreign-route")
        } else {
            app("foreign", "foreign-route")
        };
        peer.send(status(request_id, vec![reported])).await;
        while !matches!(
            peer.events.recv().await.unwrap(),
            ControlEvent::ReceiverStatus(_)
        ) {}
        if request_id == Some(1) {
            assert!(response_receiver.try_recv().unwrap().is_err());
        } else {
            assert!(response_receiver.try_recv().is_err());
        }
        assert!(peer.finish(connection, true).await.is_empty());
    }
}

#[tokio::test]
async fn receiver_transport_close_revokes_ownership() {
    let (connection, mut peer) = fixture();
    let ours = peer
        .launch(&connection, vec![app("ours", "our-route")])
        .await;
    write_json_message(
        &mut peer.writer,
        "our-route",
        SENDER_ID,
        NS_CONNECTION,
        &serde_json::json!({"type":"CLOSE"}),
    )
    .await
    .unwrap();
    while !matches!(
        peer.events.recv().await.unwrap(),
        ControlEvent::ApplicationStopped(_)
    ) {}
    connection.stop(&ours).await.unwrap();
    assert!(peer.finish(connection, false).await.is_empty());
}

#[tokio::test]
async fn explicit_stop_of_observed_foreign_app_is_a_noop() {
    let (connection, mut peer) = fixture();
    let foreign = app("foreign", "foreign-route");
    peer.observe(vec![foreign.clone()]).await;
    connection
        .stop(&parse_cast_app(&foreign).unwrap())
        .await
        .unwrap();
    assert!(peer.finish(connection, false).await.is_empty());
}
