//! Private host IPC. Unix domain sockets on macOS/Linux; loopback TCP on
//! Windows (named in `live.port`) so capture works without a Unix socket.
use super::protocol::Location;
use crate::Error;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

pub enum IpcStream {
    #[cfg(unix)]
    Unix(UnixStream),
    Tcp(TcpStream),
}

pub enum IpcListener {
    #[cfg(unix)]
    Unix(UnixListener),
    Tcp(TcpListener),
}

impl IpcStream {
    pub fn connect(location: &Location) -> io::Result<Self> {
        #[cfg(unix)]
        {
            if location.socket.exists() {
                return Ok(Self::Unix(UnixStream::connect(&location.socket)?));
            }
        }
        let addr = read_loopback_addr(&location.port_file)?;
        Ok(Self::Tcp(TcpStream::connect(addr)?))
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_read_timeout(timeout),
            Self::Tcp(s) => s.set_read_timeout(timeout),
        }
    }

    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_write_timeout(timeout),
            Self::Tcp(s) => s.set_write_timeout(timeout),
        }
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => Ok(Self::Unix(s.try_clone()?)),
            Self::Tcp(s) => Ok(Self::Tcp(s.try_clone()?)),
        }
    }

    pub fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.shutdown(how),
            Self::Tcp(s) => s.shutdown(how),
        }
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_nonblocking(nonblocking),
            Self::Tcp(s) => s.set_nonblocking(nonblocking),
        }
    }

    /// Darwin `accept()` inherits `O_NONBLOCK` from a nonblocking listener.
    /// Timeout-based reads/writes then return `WouldBlock` immediately.
    /// Product sockets must be blocking before `SO_RCVTIMEO` / `SO_SNDTIMEO`.
    pub fn normalize_for_timeout_io(&self) -> io::Result<()> {
        self.set_nonblocking(false)
    }

    #[cfg(all(unix, test))]
    pub(crate) fn is_nonblocking(&self) -> bool {
        use std::os::fd::AsRawFd;
        let fd = match self {
            Self::Unix(s) => s.as_raw_fd(),
            Self::Tcp(s) => s.as_raw_fd(),
        };
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        flags >= 0 && (flags & libc::O_NONBLOCK) != 0
    }

    pub fn pair() -> io::Result<(Self, Self)> {
        #[cfg(unix)]
        {
            let (a, b) = UnixStream::pair()?;
            Ok((Self::Unix(a), Self::Unix(b)))
        }
        #[cfg(not(unix))]
        {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            let addr = listener.local_addr()?;
            let client = TcpStream::connect(addr)?;
            let (server, _) = listener.accept()?;
            Ok((Self::Tcp(client), Self::Tcp(server)))
        }
    }

    /// Absolute deadline wait. Unix uses poll; Windows uses the remaining
    /// SO_RCVTIMEO so a later read observes the same deadline.
    pub fn wait_readable(&self, deadline: Instant) -> Result<(), Error> {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            loop {
                let left = deadline
                    .checked_duration_since(Instant::now())
                    .filter(|d| !d.is_zero())
                    .ok_or_else(|| Error::message("host_worker_timeout"))?;
                let fd = match self {
                    Self::Unix(s) => s.as_raw_fd(),
                    Self::Tcp(s) => s.as_raw_fd(),
                };
                let mut pollfd = libc::pollfd {
                    fd,
                    events: libc::POLLIN,
                    revents: 0,
                };
                let result = unsafe {
                    libc::poll(
                        &mut pollfd,
                        1,
                        left.as_millis().clamp(1, i32::MAX as u128) as i32,
                    )
                };
                if result > 0 {
                    return Ok(());
                }
                if result == 0 {
                    return Err(Error::message("host_worker_timeout"));
                }
                if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
                    return Err(Error::message("host_seat_unavailable"));
                }
            }
        }
        #[cfg(not(unix))]
        {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .filter(|d| !d.is_zero())
                .ok_or_else(|| Error::message("host_worker_timeout"))?;
            self.set_read_timeout(Some(remaining))
                .map_err(|_| Error::message("host_seat_unavailable"))
        }
    }
}

impl Read for IpcStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.read(buf),
            Self::Tcp(s) => s.read(buf),
        }
    }
}

impl Write for IpcStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.write(buf),
            Self::Tcp(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.flush(),
            Self::Tcp(s) => s.flush(),
        }
    }
}

impl IpcListener {
    pub fn bind(location: &Location) -> Result<Self, Error> {
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&location.socket);
            let listener = UnixListener::bind(&location.socket)
                .map_err(|_| Error::message("host_start_failed"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(
                    &location.socket,
                    std::fs::Permissions::from_mode(0o600),
                );
            }
            Ok(Self::Unix(listener))
        }
        #[cfg(not(unix))]
        {
            bind_loopback(location)
        }
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_nonblocking(nonblocking),
            Self::Tcp(s) => s.set_nonblocking(nonblocking),
        }
    }

    pub fn accept(&self) -> io::Result<IpcStream> {
        let stream = match self {
            #[cfg(unix)]
            Self::Unix(s) => s.accept().map(|(stream, _)| IpcStream::Unix(stream))?,
            Self::Tcp(s) => s.accept().map(|(stream, _)| IpcStream::Tcp(stream))?,
        };
        stream.normalize_for_timeout_io()?;
        Ok(stream)
    }
}

#[cfg(not(unix))]
fn bind_loopback(location: &Location) -> Result<IpcListener, Error> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|_| Error::message("host_start_failed"))?;
    let addr = listener
        .local_addr()
        .map_err(|_| Error::message("host_start_failed"))?;
    std::fs::write(&location.port_file, addr.to_string())
        .map_err(|_| Error::message("host_start_failed"))?;
    Ok(IpcListener::Tcp(listener))
}

fn read_loopback_addr(path: &Path) -> io::Result<std::net::SocketAddr> {
    let text = std::fs::read_to_string(path)?;
    text.trim()
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

/// Cast launch seam when mDNS browse is empty or blocked (common on Windows
/// firewalls). Agents pin `address` (and optional `targetID`) instead.
pub fn cast_address_pin_supported() -> bool {
    true
}

pub fn discovery_note(os: &str) -> &'static str {
    match os {
        "windows" => {
            "Windows ships mDNS browse via the same Rust stack; a host firewall can hide advertisements. If discover is empty, pin the receiver address (and optional targetID) — never invent a device."
        }
        "linux" | "macos" => {
            "mDNS browse of _googlecast._tcp is supported. Probe the user-selected idle receiver only."
        }
        _ => "Pin a receiver address if multicast discovery is unavailable.",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_port_file_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.port");
        std::fs::write(&path, "127.0.0.1:54321\n").unwrap();
        assert_eq!(
            read_loopback_addr(&path).unwrap(),
            "127.0.0.1:54321".parse().unwrap()
        );
    }

    #[test]
    fn windows_cast_seam_is_address_pin_when_mdns_is_blocked() {
        assert!(cast_address_pin_supported());
        assert!(discovery_note("windows").contains("pin the receiver address"));
        assert!(discovery_note("linux").contains("mDNS"));
        assert!(discovery_note("macos").contains("mDNS"));
    }

    #[test]
    fn accept_clears_inherited_nonblocking_before_timeouts() {
        let dir = tempfile::tempdir().unwrap();
        let location = Location {
            dir: dir.path().to_path_buf(),
            socket: dir.path().join("live.sock"),
            port_file: dir.path().join("live.port"),
            lock: dir.path().join("worker.lock"),
            last_status: dir.path().join("last-status.json"),
        };
        let listener = IpcListener::bind(&location).unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut client = IpcStream::connect(&location).unwrap();
        let accepted = loop {
            match listener.accept() {
                Ok(stream) => break stream,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("{error}"),
            }
        };
        #[cfg(unix)]
        assert!(
            !accepted.is_nonblocking(),
            "accepted product socket inherited O_NONBLOCK from the listener"
        );

        accepted.set_nonblocking(true).unwrap();
        accepted.normalize_for_timeout_io().unwrap();
        #[cfg(unix)]
        assert!(!accepted.is_nonblocking());

        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(80));
            client.write_all(b"{\"command\":\"status\"}\n").unwrap();
        });
        let mut reader = accepted;
        reader
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let mut buf = [0u8; 32];
        let n = reader
            .read(&mut buf)
            .expect("delayed request must wait, not discard WouldBlock");
        assert!(n > 0);
        writer.join().unwrap();
    }
}
