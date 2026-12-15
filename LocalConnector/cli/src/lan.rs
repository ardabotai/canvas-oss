use std::net::{IpAddr, Ipv4Addr};

/// Private IPv4 LAN only; matches LocalConnector/src/cast.py `local()`.
pub fn is_private_lan(address: &str) -> bool {
    match address.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => is_private_v4(ip),
        _ => false,
    }
}

pub fn is_private_v4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    let oct = ip.octets();
    oct[0] == 10
        || (oct[0] == 172 && (16..=31).contains(&oct[1]))
        || (oct[0] == 192 && oct[1] == 168)
}

pub fn is_cast_port(port: u16) -> bool {
    port == 8009
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_endpoints() {
        for host in ["192.168.1.3", "10.0.0.2", "172.16.2.4"] {
            assert!(is_private_lan(host), "{host}");
        }
        for host in [
            "127.0.0.1",
            "169.254.169.254",
            "8.8.8.8",
            "0.0.0.0",
            "::1",
            "evil.test",
        ] {
            assert!(!is_private_lan(host), "{host}");
        }
    }
}
