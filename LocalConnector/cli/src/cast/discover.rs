use std::net::IpAddr;
use std::time::{Duration, Instant};

use mdns_sd::{ServiceDaemon, ServiceEvent};
use serde::{Deserialize, Serialize};

use crate::error::Error;
use crate::lan::{is_cast_port, is_private_v4};
use crate::schema::format_cast_id;

const SERVICE: &str = "_googlecast._tcp.local.";
const AUDIO_MODELS: &[&str] = &[
    "chromecast audio",
    "google home",
    "google home mini",
    "google nest mini",
    "nest mini",
    "nest audio",
    "nest wifi point",
    "google nest wifi point",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CastDevice {
    pub id: String,
    pub name: String,
    pub model: String,
    pub host: String,
    pub port: u16,
    pub kind: String,
    pub screen: bool,
}

impl CastDevice {
    pub fn cast_type(model: &str) -> &'static str {
        let model = model.to_ascii_lowercase();
        if model.contains("group") {
            return "group";
        }
        if AUDIO_MODELS.iter().any(|known| model == *known) {
            return "audio";
        }
        "cast"
    }
}

/// Counts from one browse, for diagnosing an empty result. Contains no
/// addresses, names or IDs.
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryStats {
    pub advertisements: u32,
    pub resolved: u32,
    pub non_private_address: u32,
    pub non_cast_port: u32,
    pub invalid_id: u32,
    pub audio_or_group: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rejection {
    NonCastPort,
    NonPrivateAddress,
    InvalidId,
    AudioOrGroup,
}

impl DiscoveryStats {
    fn reject(&mut self, rejection: Rejection) {
        let slot = match rejection {
            Rejection::NonCastPort => &mut self.non_cast_port,
            Rejection::NonPrivateAddress => &mut self.non_private_address,
            Rejection::InvalidId => &mut self.invalid_id,
            Rejection::AudioOrGroup => &mut self.audio_or_group,
        };
        *slot += 1;
    }
}

pub fn discover(timeout: Duration) -> Result<Vec<CastDevice>, Error> {
    discover_with_stats(timeout).map(|(devices, _)| devices)
}

pub fn discover_with_stats(timeout: Duration) -> Result<(Vec<CastDevice>, DiscoveryStats), Error> {
    let mdns = ServiceDaemon::new().map_err(|err| {
        Error::cast(
            "cast_failed",
            format!("Cast discovery or launch failed. {err}"),
        )
    })?;
    let receiver = mdns.browse(SERVICE).map_err(|err| {
        Error::cast(
            "cast_failed",
            format!("Cast discovery or launch failed. {err}"),
        )
    })?;
    let deadline = Instant::now() + timeout;
    let mut devices = Vec::new();
    let mut stats = DiscoveryStats::default();
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match receiver.recv_timeout(remaining) {
            Ok(ServiceEvent::ServiceFound(..)) => {
                stats.advertisements = stats.advertisements.saturating_add(1)
            }
            Ok(ServiceEvent::ServiceResolved(info)) => {
                stats.resolved = stats.resolved.saturating_add(1);
                match classify_service(
                    info.get_addresses().iter().copied(),
                    info.get_port(),
                    |key| info.get_property_val_str(key).map(str::to_string),
                ) {
                    Ok(device) => {
                        if !devices
                            .iter()
                            .any(|existing: &CastDevice| existing.id == device.id)
                            && devices.len() < 64
                        {
                            devices.push(device);
                        }
                    }
                    Err(rejection) => stats.reject(rejection),
                }
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    let _ = mdns.shutdown();
    Ok((devices, stats))
}

pub fn device_from_service<I, F>(addresses: I, port: u16, txt: F) -> Option<CastDevice>
where
    I: IntoIterator<Item = IpAddr>,
    F: FnMut(&str) -> Option<String>,
{
    classify_service(addresses, port, txt).ok()
}

pub fn classify_service<I, F>(addresses: I, port: u16, mut txt: F) -> Result<CastDevice, Rejection>
where
    I: IntoIterator<Item = IpAddr>,
    F: FnMut(&str) -> Option<String>,
{
    if !is_cast_port(port) {
        return Err(Rejection::NonCastPort);
    }
    let host = addresses
        .into_iter()
        .find_map(|addr| match addr {
            IpAddr::V4(ip) if is_private_v4(ip) => Some(ip.to_string()),
            _ => None,
        })
        .ok_or(Rejection::NonPrivateAddress)?;
    let id = txt("id")
        .and_then(|raw| format_cast_id(&raw))
        .ok_or(Rejection::InvalidId)?;
    let name = txt("fn").unwrap_or_default();
    let name = name.chars().take(100).collect::<String>();
    let model = txt("md").unwrap_or_default();
    let model = model.chars().take(100).collect::<String>();
    let kind = CastDevice::cast_type(&model);
    if kind == "audio" || kind == "group" {
        return Err(Rejection::AudioOrGroup);
    }
    Ok(CastDevice {
        id,
        name,
        model,
        host,
        port,
        kind: "cast".into(),
        screen: kind == "cast",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn txt<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| (*v).to_string())
        }
    }

    #[test]
    fn filters_speakers_and_public_hosts() {
        let ultra = device_from_service(
            [IpAddr::V4(Ipv4Addr::new(192, 168, 1, 9))],
            8009,
            txt(&[
                ("id", "111111112222f333a444555555555555"),
                ("fn", "Demo TV"),
                ("md", "Chromecast Ultra"),
            ]),
        )
        .unwrap();
        assert_eq!(ultra.id, "11111111-2222-f333-a444-555555555555");
        assert!(ultra.screen);
        assert!(device_from_service(
            [IpAddr::V4(Ipv4Addr::new(192, 168, 1, 9))],
            8009,
            txt(&[
                ("id", "11111111111141118111111111111111"),
                ("fn", "Kitchen speaker"),
                ("md", "Google Home Mini"),
            ]),
        )
        .is_none());
        assert!(device_from_service(
            [IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))],
            8009,
            txt(&[
                ("id", "11111111111141118111111111111111"),
                ("fn", "TV"),
                ("md", "Chromecast"),
            ]),
        )
        .is_none());
    }

    #[test]
    fn classification_names_each_rejection() {
        let ip = [IpAddr::V4(Ipv4Addr::new(192, 168, 1, 9))];
        let ok = [
            ("id", "111111112222f333a444555555555555"),
            ("md", "Chromecast"),
        ];
        assert_eq!(
            classify_service(ip, 8008, txt(&ok)).unwrap_err(),
            Rejection::NonCastPort
        );
        assert_eq!(
            classify_service([IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))], 8009, txt(&ok))
                .unwrap_err(),
            Rejection::NonPrivateAddress
        );
        assert_eq!(
            classify_service(ip, 8009, txt(&[("id", "nope")])).unwrap_err(),
            Rejection::InvalidId
        );
        assert_eq!(
            classify_service(
                ip,
                8009,
                txt(&[
                    ("id", "111111112222f333a444555555555555"),
                    ("md", "Google Home Mini")
                ])
            )
            .unwrap_err(),
            Rejection::AudioOrGroup
        );
        assert!(classify_service(ip, 8009, txt(&ok)).is_ok());
    }
}
