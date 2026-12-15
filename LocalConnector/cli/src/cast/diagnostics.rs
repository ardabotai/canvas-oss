//! Why discovery came back empty, as stable hint codes plus counts. Never
//! includes addresses, interface names, device names or IDs.
use super::discover::DiscoveryStats;
use crate::lan::is_private_v4;
use serde::Serialize;
use serde_json::{json, Value};
use std::net::IpAddr;

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InterfaceSummary {
    /// Non-loopback interfaces with a private IPv4 address (home LAN).
    pub private_ipv4: u32,
    /// Non-loopback interfaces with any other IPv4 address (VPN/CGNAT/public).
    pub other_ipv4: u32,
}

pub fn local_interfaces() -> InterfaceSummary {
    let mut summary = InterfaceSummary::default();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        if interface.is_loopback() {
            continue;
        }
        if let IpAddr::V4(ip) = interface.ip() {
            if is_private_v4(ip) {
                summary.private_ipv4 += 1;
            } else if !ip.is_link_local() {
                summary.other_ipv4 += 1;
            }
        }
    }
    summary
}

/// Ordered, most actionable first. Codes are a stable API for agents.
pub fn hints(interfaces: InterfaceSummary, stats: &DiscoveryStats) -> Vec<&'static str> {
    let mut hints = Vec::new();
    if interfaces.private_ipv4 == 0 {
        hints.push("no_private_lan_interface");
    }
    if interfaces.private_ipv4 > 1 || interfaces.other_ipv4 > 0 {
        hints.push("multiple_networks_or_vpn");
    }
    if stats.advertisements == 0 && interfaces.private_ipv4 > 0 {
        hints.push("no_advertisements_heard");
    }
    if stats.advertisements > 0 && stats.resolved == 0 {
        hints.push("advertisements_not_resolved");
    }
    if stats.non_private_address > 0 {
        hints.push("receiver_on_non_private_address");
    }
    if stats.audio_or_group > 0 && stats.resolved == stats.audio_or_group {
        hints.push("only_audio_or_group_devices");
    }
    hints.push("pin_receiver_address");
    hints
}

fn explain(hint: &str) -> &'static str {
    match hint {
        "no_private_lan_interface" => "This computer has no private IPv4 address. Join the same Wi-Fi or wired LAN as the TV.",
        "multiple_networks_or_vpn" => "Several networks or a VPN are active. Multicast discovery may use the wrong one; disconnect the VPN or pin the TV address.",
        "no_advertisements_heard" => "No Cast advertisements were heard. Common causes: guest/IoT network or mesh client isolation, the TV on another VLAN/band-steered SSID, or a firewall blocking UDP 5353 (on Windows allow nova-cast on Private networks).",
        "advertisements_not_resolved" => "Cast advertisements were seen but never resolved. A firewall or router may drop mDNS responses; pin the TV address.",
        "receiver_on_non_private_address" => "A receiver advertised only a non-private address and was ignored for safety.",
        "only_audio_or_group_devices" => "Only speakers or speaker groups answered; they cannot show Canvas.",
        _ => "If the TV's IP is known (router app or TV network settings), pass address (IPv4, port 8009) and optional targetID instead of discovery.",
    }
}

pub fn report(interfaces: InterfaceSummary, stats: &DiscoveryStats) -> Value {
    let hints = hints(interfaces, stats);
    json!({
        "interfaces": interfaces,
        "browse": stats,
        "hints": hints,
        "explanations": hints.iter().map(|h| explain(h)).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAN: InterfaceSummary = InterfaceSummary {
        private_ipv4: 1,
        other_ipv4: 0,
    };

    #[test]
    fn silent_lan_points_at_isolation_and_firewall() {
        let hints = hints(LAN, &DiscoveryStats::default());
        assert_eq!(hints, ["no_advertisements_heard", "pin_receiver_address"]);
    }

    #[test]
    fn no_lan_and_vpn_come_first() {
        let hints = hints(
            InterfaceSummary {
                private_ipv4: 0,
                other_ipv4: 1,
            },
            &DiscoveryStats::default(),
        );
        assert_eq!(
            hints,
            [
                "no_private_lan_interface",
                "multiple_networks_or_vpn",
                "pin_receiver_address"
            ]
        );
    }

    #[test]
    fn partial_mdns_and_filtered_devices_are_named() {
        let unresolved = DiscoveryStats {
            advertisements: 3,
            ..Default::default()
        };
        assert!(hints(LAN, &unresolved).contains(&"advertisements_not_resolved"));
        let speakers = DiscoveryStats {
            advertisements: 2,
            resolved: 2,
            audio_or_group: 2,
            ..Default::default()
        };
        assert!(hints(LAN, &speakers).contains(&"only_audio_or_group_devices"));
        let public = DiscoveryStats {
            advertisements: 1,
            resolved: 1,
            non_private_address: 1,
            ..Default::default()
        };
        assert!(hints(LAN, &public).contains(&"receiver_on_non_private_address"));
    }

    #[test]
    fn report_has_no_addresses_and_explains_every_hint() {
        let value = report(LAN, &DiscoveryStats::default());
        assert_eq!(
            value["hints"].as_array().unwrap().len(),
            value["explanations"].as_array().unwrap().len()
        );
        let text = value.to_string();
        assert!(!text.contains("192.168"));
        assert_eq!(value["interfaces"]["privateIpv4"], 1);
    }
}
