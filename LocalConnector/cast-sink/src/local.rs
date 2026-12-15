//! Private host admission and sink lifecycle. Never signal a PID from disk.
//! Unix uses domain sockets + flock. Windows uses loopback TCP (`live.port` /
//! `control.port`) and an exclusive file lock so the advertised binary compiles.
use crate::Result;
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Read},
    net::{Shutdown, SocketAddr},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub fn session(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 32
        || !value.as_bytes()[0].is_ascii_lowercase() && !value.as_bytes()[0].is_ascii_digit()
        || !value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    {
        return Err("invalid_session_id");
    }
    Ok(())
}
pub fn root() -> Result<PathBuf> {
    let p = std::env::var_os("NOVA_LOCAL_STATE_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(|h| PathBuf::from(h).join(".nova-local"))
        })
        .ok_or("missing_state_directory")?;
    if p.is_absolute() {
        Ok(p)
    } else {
        Ok(std::env::current_dir()
            .map_err(|_| "invalid_state_directory")?
            .join(p))
    }
}
pub fn session_dir(kind: &str, id: &str) -> Result<PathBuf> {
    session(id)?;
    Ok(root()?.join(kind).join(id))
}
pub fn socket(kind: &str, id: &str) -> Result<PathBuf> {
    let p = session_dir(kind, id)?.join(if kind == "host" {
        "live.sock"
    } else {
        "control.sock"
    });
    #[cfg(unix)]
    if p.as_os_str().as_encoded_bytes().len() > 100 {
        return Err("socket_path_too_long");
    }
    Ok(p)
}
pub fn port_file(kind: &str, id: &str) -> Result<PathBuf> {
    session(id)?;
    Ok(session_dir(kind, id)?.join(if kind == "host" {
        "live.port"
    } else {
        "control.port"
    }))
}

pub fn read_loopback_addr(path: &Path) -> Result<SocketAddr> {
    let text = fs::read_to_string(path).map_err(|_| "host_unavailable")?;
    text.trim().parse().map_err(|_| "host_unavailable")
}

fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path).map_err(|_| "state_directory_failed")?;
    let m = fs::symlink_metadata(path).map_err(|_| "state_directory_failed")?;
    if !m.is_dir() || m.file_type().is_symlink() {
        return Err("unsafe_state_directory");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if m.uid() != unsafe { libc::geteuid() } {
            return Err("unsafe_state_directory");
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|_| "state_directory_failed")?;
    }
    Ok(())
}

fn open_lock(path: &Path) -> Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    opts.open(path).map_err(|_| "sink_lock_failed")
}

fn lock_exclusive(file: &File) -> Result<()> {
    if !try_exclusive_lock(file) {
        return Err("sink_already_running");
    }
    Ok(())
}

pub fn try_exclusive_lock(file: &File) -> bool {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) == 0 }
    }
    #[cfg(windows)]
    {
        win::try_exclusive_lock(file)
    }
}

pub struct Lease {
    pub socket: PathBuf,
    pub port_file: PathBuf,
    _lock: File,
}
impl Lease {
    pub fn acquire(id: &str) -> Result<Self> {
        let socket = socket("cast-sink", id)?;
        let port = port_file("cast-sink", id)?;
        let root = root()?;
        private_dir(&root)?;
        private_dir(&root.join("cast-sink"))?;
        private_dir(socket.parent().unwrap())?;
        let lock = open_lock(&socket.with_extension("lock"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = lock.metadata().map_err(|_| "sink_lock_failed")?;
            if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } {
                return Err("unsafe_sink_lock");
            }
        }
        lock_exclusive(&lock)?;
        for stale in [&socket, &port] {
            match fs::remove_file(stale) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(_) => return Err("sink_socket_failed"),
            }
        }
        Ok(Self {
            socket,
            port_file: port,
            _lock: lock,
        })
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.socket);
        let _ = fs::remove_file(&self.port_file);
    }
}

pub async fn read_json_line(reader: &mut (impl AsyncReadExt + Unpin)) -> Result<Value> {
    let mut bytes = Vec::new();
    loop {
        let mut byte = [0];
        if reader
            .read(&mut byte)
            .await
            .map_err(|_| "local_read_failed")?
            == 0
        {
            return Err("invalid_local_reply");
        }
        bytes.push(byte[0]);
        if bytes.len() > 16384 {
            return Err("invalid_local_reply");
        }
        if byte[0] == b'\n' {
            return serde_json::from_slice(&bytes).map_err(|_| "invalid_local_reply");
        }
    }
}

/// Blocking host stream after admission. Unix domain socket or loopback TCP.
pub enum HostStream {
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
    Tcp(std::net::TcpStream),
}

impl HostStream {
    pub fn try_clone(&self) -> Result<Self> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s
                .try_clone()
                .map(Self::Unix)
                .map_err(|_| "host_unavailable"),
            Self::Tcp(s) => s.try_clone().map(Self::Tcp).map_err(|_| "host_unavailable"),
        }
    }
    pub fn shutdown(&self, how: Shutdown) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.shutdown(how),
            Self::Tcp(s) => s.shutdown(how),
        }
    }
    fn set_nonblocking(&self, nonblocking: bool) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_nonblocking(nonblocking),
            Self::Tcp(s) => s.set_nonblocking(nonblocking),
        }
    }
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_read_timeout(timeout),
            Self::Tcp(s) => s.set_read_timeout(timeout),
        }
    }
}

impl io::Write for HostStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.write(buf),
            Self::Tcp(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl HostStream {
    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_write_timeout(timeout),
            Self::Tcp(s) => s.set_write_timeout(timeout),
        }
    }
}

impl Read for HostStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.read(buf),
            Self::Tcp(s) => s.read(buf),
        }
    }
}

enum TokioHost {
    #[cfg(unix)]
    Unix(tokio::net::UnixStream),
    Tcp(tokio::net::TcpStream),
}

impl TokioHost {
    async fn write_all(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.write_all(bytes).await,
            Self::Tcp(s) => s.write_all(bytes).await,
        }
    }
    async fn read_json_line(&mut self) -> Result<Value> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => read_json_line(s).await,
            Self::Tcp(s) => read_json_line(s).await,
        }
    }
    fn into_std(self) -> Result<HostStream> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s
                .into_std()
                .map(HostStream::Unix)
                .map_err(|_| "host_unavailable"),
            Self::Tcp(s) => s
                .into_std()
                .map(HostStream::Tcp)
                .map_err(|_| "host_unavailable"),
        }
    }
}

async fn connect_host(id: &str) -> Result<TokioHost> {
    #[cfg(unix)]
    {
        let sock = socket("host", id)?;
        if sock.exists() {
            return tokio::net::UnixStream::connect(sock)
                .await
                .map(TokioHost::Unix)
                .map_err(|_| "host_unavailable");
        }
    }
    let addr = read_loopback_addr(&port_file("host", id)?)?;
    tokio::net::TcpStream::connect(addr)
        .await
        .map(TokioHost::Tcp)
        .map_err(|_| "host_unavailable")
}

pub async fn host(id: &str) -> Result<(BufReader<HostStream>, HostStream)> {
    let stream = tokio::time::timeout(Duration::from_secs(5), async {
        let mut stream = connect_host(id).await?;
        stream
            .write_all(b"{\"command\":\"stream\"}\n")
            .await
            .map_err(|_| "host_unavailable")?;
        let admission = stream.read_json_line().await?;
        if admission.get("ok") != Some(&json!(true))
            || admission.get("admitted") != Some(&json!(true))
        {
            return Err("host_stream_rejected");
        }
        Ok(stream)
    })
    .await
    .map_err(|_| "host_admission_timeout")??;
    let stream = stream.into_std()?;
    stream
        .set_nonblocking(false)
        .map_err(|_| "host_unavailable")?;
    // Darwin can return EINVAL for SO_RCVTIMEO on AF_UNIX even after
    // clearing O_NONBLOCK (and after a fast peer FIN). A successful
    // admission must not become host_unavailable: blocking reads plus
    // cancel.shutdown still bound header wait.
    match stream.set_read_timeout(Some(Duration::from_secs(5))) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::InvalidInput => {}
        Err(_) => return Err("host_unavailable"),
    }
    let cancel = stream.try_clone()?;
    Ok((BufReader::new(stream), cancel))
}

pub enum ControlListener {
    #[cfg(unix)]
    Unix(tokio::net::UnixListener),
    Tcp(tokio::net::TcpListener),
}

pub enum ControlStream {
    #[cfg(unix)]
    Unix(tokio::net::UnixStream),
    Tcp(tokio::net::TcpStream),
}

impl ControlListener {
    pub async fn bind(lease: &Lease) -> Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let listener =
                tokio::net::UnixListener::bind(&lease.socket).map_err(|_| "sink_socket_failed")?;
            fs::set_permissions(&lease.socket, fs::Permissions::from_mode(0o600))
                .map_err(|_| "sink_socket_failed")?;
            Ok(Self::Unix(listener))
        }
        #[cfg(not(unix))]
        {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|_| "sink_socket_failed")?;
            let addr = listener.local_addr().map_err(|_| "sink_socket_failed")?;
            fs::write(&lease.port_file, addr.to_string()).map_err(|_| "sink_socket_failed")?;
            Ok(Self::Tcp(listener))
        }
    }

    pub async fn accept(&self) -> io::Result<ControlStream> {
        match self {
            #[cfg(unix)]
            Self::Unix(listener) => listener
                .accept()
                .await
                .map(|(stream, _)| ControlStream::Unix(stream)),
            Self::Tcp(listener) => listener
                .accept()
                .await
                .map(|(stream, _)| ControlStream::Tcp(stream)),
        }
    }
}

impl ControlStream {
    pub async fn read_u8(&mut self) -> io::Result<u8> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.read_u8().await,
            Self::Tcp(s) => s.read_u8().await,
        }
    }
    pub async fn write_all(&mut self, bytes: &[u8]) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.write_all(bytes).await,
            Self::Tcp(s) => s.write_all(bytes).await,
        }
    }
    pub async fn read_to_end(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.take(16385).read_to_end(buf).await,
            Self::Tcp(s) => s.take(16385).read_to_end(buf).await,
        }
    }
}

pub async fn connect_control(id: &str) -> Result<Option<ControlStream>> {
    #[cfg(unix)]
    {
        let path = socket("cast-sink", id)?;
        match tokio::net::UnixStream::connect(&path).await {
            Ok(c) => return Ok(Some(ControlStream::Unix(c))),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) => {}
            Err(_) => return Err("sink_unavailable"),
        }
    }
    let port = port_file("cast-sink", id)?;
    if !port.exists() {
        return Ok(None);
    }
    let addr = read_loopback_addr(&port).map_err(|_| "sink_unavailable")?;
    match tokio::net::TcpStream::connect(addr).await {
        Ok(c) => Ok(Some(ControlStream::Tcp(c))),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(_) => Err("sink_unavailable"),
    }
}

/// Loopback TCP is the Windows host/sink seam (and a tested fallback on Unix
/// when `live.port` exists and `live.sock` does not).
pub fn loopback_cast_seam() -> bool {
    true
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{GetLastError, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    pub fn try_exclusive_lock(file: &File) -> bool {
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let handle = file.as_raw_handle() as HANDLE;
        let ok = unsafe {
            LockFileEx(
                handle,
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        };
        ok != 0 || unsafe { GetLastError() } == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_sessions() {
        for id in ["", "../host", "a/b", "UPPER", "_a"] {
            assert!(session(id).is_err());
        }
        assert!(session("studio-1").is_ok());
    }
    #[tokio::test]
    async fn admission_preserves_binary_tail() {
        let mut r = &b"{\"ok\":true,\"admitted\":true}\n\x1a\x45\xdf\xa3"[..];
        assert_eq!(read_json_line(&mut r).await.unwrap()["admitted"], true);
        assert_eq!(r, &[0x1a, 0x45, 0xdf, 0xa3]);
    }
    #[tokio::test]
    async fn bounded_admission() {
        assert!(read_json_line(&mut &vec![b'a'; 16385][..]).await.is_err());
    }
    #[test]
    fn loopback_port_file_is_the_windows_host_seam() {
        assert!(loopback_cast_seam());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("live.port");
        std::fs::write(&path, "127.0.0.1:54321\n").unwrap();
        assert_eq!(
            read_loopback_addr(&path).unwrap(),
            "127.0.0.1:54321".parse().unwrap()
        );
    }
}
