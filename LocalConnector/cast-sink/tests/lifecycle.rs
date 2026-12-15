//! Real subprocess + private IPC, no browser, mDNS, receiver, or network.
//! Unix sockets stay the default host seam; loopback TCP (`live.port`) is the
//! Windows cast/sink path and is exercised on every OS.
use nova_cast_sink::local::try_exclusive_lock;
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

enum HostListener {
    #[cfg(unix)]
    Unix(UnixListener),
    Tcp(TcpListener),
}

enum HostClient {
    #[cfg(unix)]
    Unix(UnixStream),
    Tcp(TcpStream),
}

impl HostListener {
    fn bind(host: &std::path::Path, tcp: bool) -> Self {
        std::fs::create_dir_all(host).unwrap();
        if tcp {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            std::fs::write(
                host.join("live.port"),
                listener.local_addr().unwrap().to_string(),
            )
            .unwrap();
            return Self::Tcp(listener);
        }
        #[cfg(unix)]
        {
            let listener = UnixListener::bind(host.join("live.sock")).unwrap();
            listener.set_nonblocking(true).unwrap();
            Self::Unix(listener)
        }
        #[cfg(not(unix))]
        Self::bind(host, true)
    }

    fn accept_deadline(&self, deadline: Instant) -> HostClient {
        loop {
            let result = match self {
                #[cfg(unix)]
                Self::Unix(listener) => listener.accept().map(|(s, _)| HostClient::Unix(s)),
                Self::Tcp(listener) => listener.accept().map(|(s, _)| HostClient::Tcp(s)),
            };
            match result {
                Ok(s) => return s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "host was never connected");
                    thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("host accept: {e}"),
            }
        }
    }
}

impl HostClient {
    fn set_nonblocking(&self, value: bool) {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.set_nonblocking(value).unwrap(),
            Self::Tcp(s) => s.set_nonblocking(value).unwrap(),
        }
    }
    fn set_read_timeout(&self, timeout: Option<Duration>) {
        apply_socket_timeout(
            match self {
                #[cfg(unix)]
                Self::Unix(s) => s.set_read_timeout(timeout),
                Self::Tcp(s) => s.set_read_timeout(timeout),
            },
            "set_read_timeout",
        );
    }
    fn set_write_timeout(&self, timeout: Option<Duration>) {
        apply_socket_timeout(
            match self {
                #[cfg(unix)]
                Self::Unix(s) => s.set_write_timeout(timeout),
                Self::Tcp(s) => s.set_write_timeout(timeout),
            },
            "set_write_timeout",
        );
    }
}

/// Darwin `setsockopt(SO_RCVTIMEO/SO_SNDTIMEO)` returns `EINVAL` on a Unix
/// socket that still has `O_NONBLOCK` (accepted fds inherit it from a
/// nonblocking listener) and can also return `EINVAL` after a fast peer FIN.
/// Callers put the socket in blocking mode first; a timeout failure then
/// must not abort the helper.
fn apply_socket_timeout(result: std::io::Result<()>, what: &str) {
    match result {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {}
        Err(e) => panic!("{what}: {e}"),
    }
}

impl Read for HostClient {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.read(buf),
            Self::Tcp(s) => s.read(buf),
        }
    }
}

impl Write for HostClient {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.write(buf),
            Self::Tcp(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            #[cfg(unix)]
            Self::Unix(s) => s.flush(),
            Self::Tcp(s) => s.flush(),
        }
    }
}

fn spawn(root: &std::path::Path, cmd: &str, input: Value) -> Child {
    let mut c = Command::new(env!("CARGO_BIN_EXE_nova-cast-sink"))
        .arg(cmd)
        .env("NOVA_LOCAL_STATE_DIR", root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    c.stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    c
}
fn invoke(root: &std::path::Path, cmd: &str) -> Value {
    let out = spawn(root, cmd, json!({"sessionID":"sim"}))
        .wait_with_output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
fn wait_exit(c: &mut Child) {
    wait_exit_within(c, Duration::from_secs(10));
}
fn wait_exit_within(c: &mut Child, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        if c.try_wait().unwrap().is_some() {
            return;
        }
        if Instant::now() > deadline {
            let _ = c.kill();
            let _ = c.wait();
            panic!("sink leaked/hung");
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn trickling_admission(stop_signal: Option<i32>, stop_command: bool, dry_run: bool, tcp: bool) {
    let root = root();
    let host = root.path().join("host/sim");
    let listener = HostListener::bind(&host, tcp);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let h = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(9);
        let mut s = listener.accept_deadline(deadline);
        s.set_nonblocking(false);
        s.set_read_timeout(Some(Duration::from_millis(50)));
        s.set_write_timeout(Some(Duration::from_secs(1)));
        let mut byte = [0];
        let mut request = Vec::new();
        loop {
            s.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
            if byte[0] == b'\n' {
                break;
            }
        }
        assert_eq!(request, b"{\"command\":\"stream\"}\n");
        s.write_all(b"{\"ok\":true,\"admitted\":").unwrap();
        let mut ticks = 0;
        while Instant::now() < deadline {
            if s.write_all(b" ").is_err() {
                return true;
            }
            ticks += 1;
            if ticks == 3 {
                ready_tx.send(()).unwrap();
            }
            match s.read(&mut byte) {
                Ok(0) => return true,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => return true,
                other => panic!("unexpected host read: {other:?}"),
            }
        }
        false
    });
    let started = Instant::now();
    let input = if dry_run {
        json!({"sessionID":"sim","dryRun":true})
    } else {
        json!({"sessionID":"sim","address":"192.168.255.254"})
    };
    let mut c = spawn(root.path(), "start", input);
    ready_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let lock_path = root.path().join("cast-sink/sim/control.lock");
    let lock = std::fs::File::open(&lock_path).unwrap();
    assert!(
        !try_exclusive_lock(&lock),
        "running helper must own the lease"
    );
    let canceled = stop_command || stop_signal.is_some();
    let stopping = Instant::now();
    if stop_command {
        assert_eq!(invoke(root.path(), "stop")["state"], "stopping");
    }
    if let Some(signal) = stop_signal {
        #[cfg(unix)]
        assert_eq!(unsafe { libc::kill(c.id() as libc::pid_t, signal) }, 0);
        #[cfg(not(unix))]
        {
            let _ = signal;
            let _ = c.kill();
        }
    }
    wait_exit_within(&mut c, Duration::from_secs(if canceled { 2 } else { 7 }));
    let out = c.wait_with_output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    if canceled {
        assert!(stopping.elapsed() < Duration::from_secs(2));
        assert!(out.status.success(), "{stdout}");
        assert!(stdout.contains("\"state\":\"stopped\""), "{stdout}");
    } else {
        assert!(started.elapsed() >= Duration::from_millis(4500), "{stdout}");
        assert!(started.elapsed() < Duration::from_secs(7));
        assert!(!out.status.success());
        assert!(stdout.contains("host_admission_timeout"), "{stdout}");
    }
    assert!(
        !root.path().join("cast-sink/sim/control.sock").exists(),
        "lease socket survived helper exit"
    );
    assert!(
        !root.path().join("cast-sink/sim/control.port").exists(),
        "lease port file survived helper exit"
    );
    let lock = std::fs::File::open(&lock_path).unwrap();
    assert!(try_exclusive_lock(&lock), "session lock was not released");
    assert!(h.join().unwrap(), "pending admission socket was not closed");
    assert_eq!(invoke(root.path(), "status")["state"], "inactive");
}

#[test]
fn stop_before_trickling_admission_completes_releases_lease() {
    trickling_admission(None, true, true, false);
}

#[cfg(unix)]
#[test]
fn sigterm_before_trickling_admission_completes_releases_lease() {
    trickling_admission(Some(libc::SIGTERM), false, true, false);
}

#[cfg(unix)]
#[test]
fn sigint_before_trickling_admission_completes_releases_lease() {
    trickling_admission(Some(libc::SIGINT), false, true, false);
}

#[test]
fn admission_deadline_is_absolute_despite_trickling_reply() {
    trickling_admission(None, false, true, false);
}

#[test]
fn loopback_tcp_admission_is_the_windows_cast_seam() {
    trickling_admission(None, true, true, true);
}

fn root() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("ncs-").tempdir().unwrap()
}

#[cfg(unix)]
#[test]
fn accepted_unix_socket_takes_read_timeout_only_after_blocking() {
    use std::os::unix::net::{UnixListener, UnixStream};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("t.sock");
    let listener = UnixListener::bind(&path).unwrap();
    listener.set_nonblocking(true).unwrap();
    let _client = UnixStream::connect(&path).unwrap();
    let (server, _) = loop {
        match listener.accept() {
            Ok(s) => break s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(1));
            }
            Err(e) => panic!("accept: {e}"),
        }
    };
    server.set_nonblocking(false).unwrap();
    server
        .set_read_timeout(Some(Duration::from_secs(1)))
        .expect("SO_RCVTIMEO must work once the accepted Unix socket is blocking");
}

fn admit_once(
    host: std::path::PathBuf,
    payload: Vec<u8>,
    tcp: bool,
) -> (thread::JoinHandle<()>, std::sync::mpsc::Receiver<()>) {
    let (admitted_tx, admitted_rx) = std::sync::mpsc::channel();
    let h = thread::spawn(move || {
        let listener = HostListener::bind(&host, tcp);
        let mut s = listener.accept_deadline(Instant::now() + Duration::from_secs(10));
        // Accepted Unix sockets inherit O_NONBLOCK from the listener on Darwin.
        // SO_RCVTIMEO then returns EINVAL unless the fd is blocking first.
        s.set_nonblocking(false);
        s.set_read_timeout(Some(Duration::from_secs(10)));
        let mut b = [0u8; 128];
        assert!(s.read(&mut b).unwrap() > 0);
        s.write_all(&payload).unwrap();
        admitted_tx.send(()).unwrap();
        // Hold the admitted stream with no media bytes so the sink stays in
        // header wait until stop shuts the socket down.
        let _ = s.read(&mut b);
    });
    (h, admitted_rx)
}

#[test]
fn stop_during_header_wait_and_duplicate_start_are_safe() {
    let root = root();
    let host = root.path().join("host/sim");
    let (h, admitted) = admit_once(host, b"{\"ok\":true,\"admitted\":true}\n".to_vec(), false);
    let mut first = spawn(
        root.path(),
        "start",
        json!({"sessionID":"sim","dryRun":true}),
    );
    admitted
        .recv_timeout(Duration::from_secs(4))
        .expect("host never wrote admission; sink never reached header wait");
    let deadline = Instant::now() + Duration::from_secs(4);
    while invoke(root.path(), "status")["state"] == "inactive" {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    let second = spawn(
        root.path(),
        "start",
        json!({"sessionID":"sim","dryRun":true}),
    )
    .wait_with_output()
    .unwrap();
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stdout).contains("sink_already_running"));
    assert_eq!(invoke(root.path(), "stop")["state"], "stopping");
    wait_exit(&mut first);
    assert!(first.wait().unwrap().success());
    h.join().unwrap();
    assert_eq!(invoke(root.path(), "status")["state"], "inactive");
    let third = spawn(
        root.path(),
        "start",
        json!({"sessionID":"sim","dryRun":true}),
    )
    .wait_with_output()
    .unwrap();
    assert!(!String::from_utf8_lossy(&third.stdout).contains("sink_already_running"));
}

#[test]
fn admission_rejection_and_malformed_media_fail_without_leaks() {
    for payload in [
        b"{\"ok\":false}\n".as_slice(),
        b"{\"ok\":true,\"admitted\":true}\ninvalid webm",
    ] {
        let root = root();
        let host = root.path().join("host/sim");
        let (h, _admitted) = admit_once(host, payload.to_vec(), false);
        let mut c = spawn(
            root.path(),
            "start",
            json!({"sessionID":"sim","dryRun":true}),
        );
        wait_exit(&mut c);
        let out = c.wait_with_output().unwrap();
        assert!(!out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("\"state\":\"failed\""));
        h.join().unwrap();
        assert_eq!(invoke(root.path(), "status")["state"], "inactive");
    }
}

#[test]
fn dry_run_rejects_a_target_before_any_host_connection() {
    let root = root();
    let out = spawn(
        root.path(),
        "start",
        json!({"sessionID":"sim","dryRun":true,"targetName":"Fixture Display"}),
    )
    .wait_with_output()
    .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("dry_run_must_not_have_target"));
}

#[test]
fn live_start_reaches_host_admission_without_upstream_gate() {
    let root = root();
    let out = spawn(
        root.path(),
        "start",
        json!({"sessionID":"sim","address":"192.168.255.254"}),
    )
    .wait_with_output()
    .unwrap();
    assert!(!out.status.success());
    let stdout = String::from_utf8(out.stdout).unwrap();
    let replies: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.first().unwrap()["state"], "starting");
    assert_eq!(replies.last().unwrap()["error"], "host_unavailable");
    assert_eq!(invoke(root.path(), "status")["state"], "inactive");
}

#[test]
fn live_stop_during_admission_releases_lease_without_connecting_receiver() {
    trickling_admission(None, true, false, false);
}

#[cfg(unix)]
#[test]
fn live_sigterm_during_admission_releases_lease_without_connecting_receiver() {
    trickling_admission(Some(libc::SIGTERM), false, false, false);
}

#[cfg(unix)]
#[test]
fn live_sigint_during_admission_releases_lease_without_connecting_receiver() {
    trickling_admission(Some(libc::SIGINT), false, false, false);
}

#[test]
fn live_admission_deadline_is_absolute_without_connecting_receiver() {
    trickling_admission(None, false, false, false);
}

#[test]
fn household_and_third_party_selectors_are_admitted_without_lan_operations() {
    for selector in [
        json!({"targetID":"111111112222f333a444555555555555"}),
        json!({"targetID":"11111111-2222-F333-A444-555555555555"}),
        json!({"targetName":"Demo TV"}),
        json!({"targetName":"Demo Ultra"}),
        json!({"targetName":"Ultra"}),
        json!({"address":"192.168.50.10"}),
        json!({"address":"192.168.50.10:8009"}),
        json!({"targetName":"My own display"}),
        json!({"address":"192.168.1.25:8009"}),
        json!({"targetID":"2222222233339444b555666666666666","address":"192.168.50.10:8009"}),
    ] {
        let root = root();
        let out = spawn(root.path(), "start", selector)
            .wait_with_output()
            .unwrap();
        assert!(!out.status.success());
        let reply: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(reply["error"], "missing_session_id");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }
}

#[test]
fn pinned_address_and_id_reach_host_without_discovery() {
    let root = root();
    let out = spawn(root.path(), "start", json!({"sessionID":"sim", "targetID":"2222222233339444b555666666666666", "address":"192.168.50.11:8009"})).wait_with_output().unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("host_unavailable"));
}
