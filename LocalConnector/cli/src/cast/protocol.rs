use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

use prost::Message;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, ClientConnection, DigitallySignedStruct, SignatureScheme, StreamOwned};
use serde_json::{json, Value};

use crate::error::Error;

pub const NS_CONNECTION: &str = "urn:x-cast:com.google.cast.tp.connection";
pub const NS_HEARTBEAT: &str = "urn:x-cast:com.google.cast.tp.heartbeat";
pub const NS_RECEIVER: &str = "urn:x-cast:com.google.cast.receiver";
pub const NS_NOVA: &str = "urn:x-cast:ai.ardabot.nova";
pub const SENDER: &str = "sender-0";
pub const RECEIVER: &str = "receiver-0";

#[derive(Clone, PartialEq, prost::Message)]
pub struct CastMessage {
    #[prost(enumeration = "ProtocolVersion", required, tag = "1")]
    pub protocol_version: i32,
    #[prost(string, required, tag = "2")]
    pub source_id: String,
    #[prost(string, required, tag = "3")]
    pub destination_id: String,
    #[prost(string, required, tag = "4")]
    pub namespace: String,
    #[prost(enumeration = "PayloadType", required, tag = "5")]
    pub payload_type: i32,
    #[prost(string, optional, tag = "6")]
    pub payload_utf8: Option<String>,
    #[prost(bytes = "vec", optional, tag = "7")]
    pub payload_binary: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, prost::Enumeration)]
#[repr(i32)]
pub enum ProtocolVersion {
    Castv210 = 0,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, prost::Enumeration)]
#[repr(i32)]
pub enum PayloadType {
    String = 0,
    Binary = 1,
}

#[derive(Debug)]
struct NoVerifier;

impl ServerCertVerifier for NoVerifier {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &rustls::crypto::ring::default_provider().signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        rustls::crypto::ring::default_provider()
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub struct CastConnection {
    stream: StreamOwned<ClientConnection, TcpStream>,
    request_id: u64,
}

impl CastConnection {
    pub fn connect(host: &str, port: u16) -> Result<Self, Error> {
        rustls::crypto::ring::default_provider()
            .install_default()
            .ok();
        let tcp = TcpStream::connect_timeout(
            &format!("{host}:{port}")
                .parse()
                .map_err(|_| Error::cast("invalid_endpoint", "Cast device is not a private IPv4 LAN endpoint on port 8009."))?,
            Duration::from_secs(8),
        )
        .map_err(|_| {
            Error::cast(
                "device_unreachable",
                "Cannot reach the selected Cast device. Verify the computer is on the same private LAN as the TV and that LocalConnector setup completed. If the TV cleared Backdrop then returned to standby with no Canvas app, the receiver did not stay running; inspect the screen and reset_launch. Do not assume playback was unchanged.",
            )
        })?;
        tcp.set_nodelay(true)?;
        let config = ClientConfig::builder()
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerifier))
            .with_no_client_auth();
        let server_name = ServerName::try_from(host.to_string()).map_err(|_| {
            Error::cast(
                "invalid_endpoint",
                "Cast device is not a private IPv4 LAN endpoint on port 8009.",
            )
        })?;
        let tls = ClientConnection::new(Arc::new(config), server_name)
            .map_err(|err| Error::message(format!("Cast TLS failed: {err}")))?;
        let mut conn = CastConnection {
            stream: StreamOwned::new(tls, tcp),
            request_id: 1,
        };
        conn.send_json(
            NS_CONNECTION,
            RECEIVER,
            &json!({"type":"CONNECT","origin":{},"userAgent":"nova-cast"}),
        )?;
        Ok(conn)
    }

    pub fn next_request_id(&mut self) -> u64 {
        let id = self.request_id;
        self.request_id += 1;
        id
    }

    pub fn send_json(
        &mut self,
        namespace: &str,
        destination: &str,
        payload: &Value,
    ) -> Result<(), Error> {
        let message = CastMessage {
            protocol_version: ProtocolVersion::Castv210 as i32,
            source_id: SENDER.to_string(),
            destination_id: destination.to_string(),
            namespace: namespace.to_string(),
            payload_type: PayloadType::String as i32,
            payload_utf8: Some(payload.to_string()),
            payload_binary: None,
        };
        write_frame(&mut self.stream, &message)
    }

    pub fn launch(&mut self, app_id: &str) -> Result<(), Error> {
        let request_id = self.next_request_id();
        self.send_json(
            NS_RECEIVER,
            RECEIVER,
            &json!({"type":"LAUNCH","appId":app_id,"requestId":request_id}),
        )
    }

    pub fn get_status(&mut self) -> Result<u64, Error> {
        let request_id = self.next_request_id();
        self.send_json(
            NS_RECEIVER,
            RECEIVER,
            &json!({"type":"GET_STATUS","requestId":request_id}),
        )?;
        Ok(request_id)
    }

    pub fn recv(&mut self, timeout: Duration) -> Result<Option<Incoming>, Error> {
        self.stream
            .sock
            .set_read_timeout(Some(timeout))
            .map_err(Error::from)?;
        match read_frame(&mut self.stream) {
            Ok(message) => Ok(Some(Incoming::from_message(message)?)),
            Err(err) if timed_out(&err) => Ok(None),
            Err(err) => Err(err),
        }
    }

    pub fn close(&mut self) {
        let _ = self.send_json(NS_CONNECTION, RECEIVER, &json!({"type":"CLOSE"}));
    }
}

/// CAST-v2 I/O boundary. Tests supply an in-memory channel, never a TV.
pub trait CastChannel {
    fn recv(&mut self, timeout: Duration) -> Result<Option<Incoming>, Error>;
    fn send_json(
        &mut self,
        namespace: &str,
        destination: &str,
        payload: &Value,
    ) -> Result<(), Error>;
    fn get_status(&mut self) -> Result<u64, Error>;
}

impl CastChannel for CastConnection {
    fn recv(&mut self, timeout: Duration) -> Result<Option<Incoming>, Error> {
        self.recv(timeout)
    }
    fn send_json(
        &mut self,
        namespace: &str,
        destination: &str,
        payload: &Value,
    ) -> Result<(), Error> {
        self.send_json(namespace, destination, payload)
    }
    fn get_status(&mut self) -> Result<u64, Error> {
        self.get_status()
    }
}

impl Drop for CastConnection {
    fn drop(&mut self) {
        self.close();
    }
}

#[derive(Debug, Clone)]
pub struct Incoming {
    pub namespace: String,
    pub source_id: String,
    pub payload: Value,
}

impl Incoming {
    fn from_message(message: CastMessage) -> Result<Self, Error> {
        Ok(Incoming {
            namespace: message.namespace,
            source_id: message.source_id,
            payload: decode_nova_json(&message.payload_utf8.unwrap_or_default()),
        })
    }

    pub fn msg_type(&self) -> &str {
        self.payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
    }

    pub fn pair_link(&self) -> Option<&str> {
        self.payload
            .get("pair")
            .and_then(|pair| pair.get("link"))
            .and_then(Value::as_str)
            .filter(|link| !link.is_empty())
    }
}

/// CAF JSON namespaces usually send an object. Ultra may wrap that object in a
/// JSON string or `{data: "..."}` envelope.
pub fn decode_nova_json(text: &str) -> Value {
    let mut value = if text.is_empty() {
        json!({})
    } else {
        serde_json::from_str(text).unwrap_or_else(|_| json!({"raw": text}))
    };
    for _ in 0..2 {
        value = match value {
            Value::String(inner) => serde_json::from_str(&inner).unwrap_or(Value::String(inner)),
            Value::Object(mut map) => {
                if map.get("type").and_then(Value::as_str).is_some() {
                    Value::Object(map)
                } else if let Some(Value::String(inner)) = map.remove("data") {
                    serde_json::from_str(&inner).unwrap_or(Value::Object(map))
                } else if let Some(inner) = map.remove("data") {
                    inner
                } else {
                    Value::Object(map)
                }
            }
            other => other,
        };
        if value.get("type").and_then(Value::as_str).is_some() {
            break;
        }
    }
    value
}

fn write_frame<W: Write>(writer: &mut W, message: &CastMessage) -> Result<(), Error> {
    let mut body = Vec::new();
    message
        .encode(&mut body)
        .map_err(|err| Error::message(format!("Invalid Cast response. {err}")))?;
    if body.len() > 256 * 1024 {
        return Err(Error::message("Invalid Cast response."));
    }
    let len = (body.len() as u32).to_be_bytes();
    writer.write_all(&len)?;
    writer.write_all(&body)?;
    writer.flush()?;
    Ok(())
}

fn read_frame<R: Read>(reader: &mut R) -> Result<CastMessage, Error> {
    let mut header = [0u8; 4];
    reader.read_exact(&mut header)?;
    let len = u32::from_be_bytes(header) as usize;
    if len == 0 || len > 256 * 1024 {
        return Err(Error::message("Invalid Cast response."));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    CastMessage::decode(body.as_slice()).map_err(|_| Error::message("Invalid Cast response."))
}

fn timed_out(err: &Error) -> bool {
    let text = err.to_string();
    text.contains("timed out")
        || text.contains("WouldBlock")
        || text.contains("Resource temporarily unavailable")
}

pub fn encode_message(message: &CastMessage) -> Result<Vec<u8>, Error> {
    let mut body = Vec::new();
    message
        .encode(&mut body)
        .map_err(|err| Error::message(err.to_string()))?;
    let mut frame = (body.len() as u32).to_be_bytes().to_vec();
    frame.extend_from_slice(&body);
    Ok(frame)
}

pub fn decode_message(frame: &[u8]) -> Result<CastMessage, Error> {
    if frame.len() < 4 {
        return Err(Error::message("Invalid Cast response."));
    }
    let len = u32::from_be_bytes(frame[0..4].try_into().unwrap()) as usize;
    CastMessage::decode(&frame[4..4 + len]).map_err(|_| Error::message("Invalid Cast response."))
}

#[allow(dead_code)]
pub fn wait_deadline(deadline: Instant) -> Duration {
    deadline.saturating_duration_since(Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_cast_frames() {
        let message = CastMessage {
            protocol_version: ProtocolVersion::Castv210 as i32,
            source_id: SENDER.to_string(),
            destination_id: RECEIVER.to_string(),
            namespace: NS_NOVA.to_string(),
            payload_type: PayloadType::String as i32,
            payload_utf8: Some(r#"{"type":"hello"}"#.into()),
            payload_binary: None,
        };
        let frame = encode_message(&message).unwrap();
        let decoded = decode_message(&frame).unwrap();
        assert_eq!(decoded.namespace, NS_NOVA);
        assert_eq!(decoded.payload_utf8.as_deref(), Some(r#"{"type":"hello"}"#));
    }

    #[test]
    fn unwraps_string_and_data_enveloped_nova_payloads() {
        let object = decode_nova_json(
            r#"{"type":"state","pair":{"link":"https://nova.test/agent#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#,
        );
        assert_eq!(object["type"], "state");
        let wrapped = decode_nova_json(
            r#""{\"type\":\"state\",\"pair\":{\"link\":\"https://nova.test/agent#aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}}""#,
        );
        assert_eq!(wrapped["type"], "state");
        let data = decode_nova_json(r#"{"data":"{\"type\":\"authorize\",\"requestID\":\"r\"}"}"#);
        assert_eq!(data["type"], "authorize");
        assert_eq!(data["requestID"], "r");
    }
}
