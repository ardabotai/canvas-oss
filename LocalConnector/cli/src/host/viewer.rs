use super::ipc::IpcStream;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_CHUNK: usize = 1024 * 1024;
const WRITE_DEADLINE: Duration = Duration::from_millis(250);

/// Remaining time until an absolute write deadline. `write_all` + SO_SNDTIMEO
/// would reset 250 ms on every syscall; callers must shrink this each write.
pub(crate) fn remaining_write_timeout(deadline: Instant, now: Instant) -> Option<Duration> {
    deadline
        .checked_duration_since(now)
        .filter(|d| !d.is_zero())
}

fn write_all_deadline(
    socket: &mut IpcStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> io::Result<()> {
    while !bytes.is_empty() {
        let Some(left) = remaining_write_timeout(deadline, Instant::now()) else {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "write deadline"));
        };
        match socket.set_write_timeout(Some(left)) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::InvalidInput => {}
            Err(error) => return Err(error),
        }
        match socket.write(bytes) {
            Ok(0) => return Err(io::Error::new(io::ErrorKind::WriteZero, "write zero")),
            Ok(n) => bytes = &bytes[n..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub struct Viewer {
    socket: Mutex<IpcStream>,
    generation: u64,
    closed: AtomicBool,
    bytes: AtomicU64,
    queued: AtomicU64,
    on_close: Box<dyn Fn(u64) + Send + Sync>,
}

impl Viewer {
    pub fn new(
        socket: IpcStream,
        generation: u64,
        on_close: impl Fn(u64) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let _ = socket.normalize_for_timeout_io();
        Arc::new(Self {
            socket: Mutex::new(socket),
            generation,
            closed: AtomicBool::new(false),
            bytes: AtomicU64::new(0),
            queued: AtomicU64::new(0),
            on_close: Box::new(on_close),
        })
    }

    /// Take the current viewer without calling close() under the slot lock.
    /// close() may reacquire this mutex via on_close.
    pub fn take_from(slot: &Mutex<Option<Arc<Self>>>) -> Option<Arc<Self>> {
        slot.lock().ok().and_then(|mut current| current.take())
    }

    pub fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::SeqCst)
    }

    pub fn close(&self) {
        if self
            .closed
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        if let Ok(socket) = self.socket.lock() {
            let _ = socket.shutdown(std::net::Shutdown::Both);
        }
        (self.on_close)(self.generation);
    }

    pub fn accept(&self, generation: u64, data: &str) {
        if self.closed() || generation != self.generation {
            return;
        }
        if data.len() > 3 * 1024 * 1024 {
            self.close();
            return;
        }
        let Ok(bytes) = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
        else {
            self.close();
            return;
        };
        let queued = self.queued.load(Ordering::SeqCst);
        if bytes.len() > MAX_CHUNK || queued.saturating_add(bytes.len() as u64) > MAX_CHUNK as u64 {
            self.close();
            return;
        }
        self.queued.fetch_add(bytes.len() as u64, Ordering::SeqCst);
        let mut socket = {
            let guard = match self.socket.lock() {
                Ok(guard) => guard,
                Err(_) => {
                    self.queued.fetch_sub(bytes.len() as u64, Ordering::SeqCst);
                    self.close();
                    return;
                }
            };
            match guard.try_clone() {
                Ok(clone) => clone,
                Err(_) => {
                    drop(guard);
                    self.queued.fetch_sub(bytes.len() as u64, Ordering::SeqCst);
                    self.close();
                    return;
                }
            }
        };
        let deadline = Instant::now() + WRITE_DEADLINE;
        if write_all_deadline(&mut socket, &bytes, deadline).is_err() {
            self.queued.fetch_sub(bytes.len() as u64, Ordering::SeqCst);
            self.close();
            return;
        }
        self.queued.fetch_sub(bytes.len() as u64, Ordering::SeqCst);
        self.bytes.fetch_add(bytes.len() as u64, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::atomic::AtomicU64;
    use std::sync::{Arc, Mutex};

    #[test]
    fn write_failure_close_does_not_deadlock_when_on_close_locks_slot() {
        let (reader, writer) = IpcStream::pair().unwrap();
        // A TCP peer's FIN can arrive after the first write succeeds. Force a
        // write failure so this tests the close callback, not FIN delivery.
        writer.shutdown(std::net::Shutdown::Write).unwrap();
        drop(reader);
        let slot: Arc<Mutex<Option<Arc<Viewer>>>> = Arc::new(Mutex::new(None));
        let on_close_slot = slot.clone();
        let viewer = Viewer::new(writer, 1, move |_| {
            let _guard = on_close_slot.lock().unwrap();
        });
        *slot.lock().unwrap() = Some(viewer.clone());
        let current = slot.lock().ok().and_then(|guard| guard.clone());
        let chunk = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b"webm");
        let started = std::time::Instant::now();
        current.unwrap().accept(1, &chunk);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "accept/close reacquired the viewer slot and deadlocked"
        );
        assert!(viewer.closed());
    }

    #[test]
    fn teardown_does_not_hold_the_slot_across_close() {
        let (_reader, writer) = IpcStream::pair().unwrap();
        let slot: Arc<Mutex<Option<Arc<Viewer>>>> = Arc::new(Mutex::new(None));
        let on_close_slot = slot.clone();
        let viewer = Viewer::new(writer, 3, move |_| {
            let _guard = on_close_slot.lock().unwrap();
        });
        *slot.lock().unwrap() = Some(viewer.clone());
        let started = std::time::Instant::now();
        if let Some(current) = Viewer::take_from(&slot) {
            current.close();
        }
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "recovery teardown held the viewer mutex across close()"
        );
        assert!(viewer.closed());
        assert!(slot.lock().unwrap().is_none());
    }

    #[test]
    fn blocked_consumer_does_not_hang_close_or_recovery() {
        let (reader, writer) = IpcStream::pair().unwrap();
        let closed = Arc::new(AtomicU64::new(0));
        let notify = closed.clone();
        let viewer = Viewer::new(writer, 1, move |_| {
            notify.store(1, Ordering::SeqCst);
        });
        let chunk = base64::Engine::encode(
            &base64::engine::general_purpose::STANDARD,
            &vec![0u8; 256 * 1024],
        );
        let writer = viewer.clone();
        let started = std::time::Instant::now();
        let pump = std::thread::spawn(move || {
            for _ in 0..16 {
                writer.accept(1, &chunk);
                if writer.closed() {
                    return;
                }
            }
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        viewer.close();
        pump.join().unwrap();
        assert!(
            started.elapsed() < std::time::Duration::from_secs(2),
            "accept held the socket across a blocking write and hung close()"
        );
        assert!(viewer.closed());
        assert_eq!(closed.load(Ordering::SeqCst), 1);
        drop(reader);
    }

    #[test]
    fn write_deadline_is_absolute_not_reset_per_syscall() {
        let start = Instant::now();
        let deadline = start + WRITE_DEADLINE;
        assert_eq!(
            remaining_write_timeout(deadline, start + Duration::from_millis(200)),
            Some(Duration::from_millis(50))
        );
        assert_eq!(
            remaining_write_timeout(deadline, start + Duration::from_millis(250)),
            None
        );
        assert_eq!(
            remaining_write_timeout(deadline, start + Duration::from_millis(400)),
            None
        );
        assert_ne!(
            remaining_write_timeout(deadline, start + Duration::from_millis(200)),
            Some(WRITE_DEADLINE),
            "a later write must see the remaining budget, not a fresh 250 ms"
        );
    }

    #[test]
    fn stale_generation_and_oversize_chunks_never_write() {
        let (mut reader, writer) = IpcStream::pair().unwrap();
        reader.set_nonblocking(true).unwrap();
        let closed = Arc::new(AtomicU64::new(0));
        let notify = closed.clone();
        let viewer = Viewer::new(writer, 2, move |generation| {
            notify.store(generation, Ordering::SeqCst);
        });
        viewer.accept(
            1,
            &base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b"no"),
        );
        let mut buf = [0; 8];
        assert_eq!(reader.read(&mut buf).unwrap_or(0), 0);
        let huge = "A".repeat(3 * 1024 * 1024 + 8);
        viewer.accept(2, &huge);
        assert!(viewer.closed());
        assert_eq!(closed.load(Ordering::SeqCst), 2);
    }
}
