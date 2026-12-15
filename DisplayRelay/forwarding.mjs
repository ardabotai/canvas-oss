// One upload -> one response. Pass original Buffers directly; never aggregate,
// parse media or drop arbitrary WebM bytes. A stalled consumer gets disconnected.
export function forwardMedia(
  upload,
  download,
  {
    stallMS = 2000,
    idleMS = 15000,
    maxBufferedBytes = 262144,
    maxChunkBytes = 262144,
    onFinish = () => {},
    onBytes = () => {},
    onPause = () => {},
    clock = Date.now,
  } = {},
) {
  let closed = false,
    deadline = null,
    paused = false;
  const stats = {
    bytes: 0,
    chunks: 0,
    pauses: 0,
    maxWritableBytes: 0,
    lastChunkAt: null,
  };
  const clearDrain = () => {
    if (deadline !== null) clearTimeout(deadline);
    deadline = null;
    download.off("drain", drain);
    paused = false;
  };
  const cleanup = () => {
    clearDrain();
    upload.off("data", data);
    upload.off("end", end);
    upload.off("aborted", aborted);
    upload.off("error", error);
    upload.off("timeout", idle);
    upload.setTimeout?.(0);
    download.off("close", gone);
    download.off("error", error);
  };
  const finish = (reason, graceful = false) => {
    if (closed) return;
    closed = true;
    cleanup();
    // Release accounting before destroy events, which may synchronously reenter.
    onFinish(reason, graceful);
    if (graceful) download.end();
    else {
      upload.destroy();
      download.destroy();
    }
  };
  const drain = () => {
    clearDrain();
    if (!closed) upload.resume();
  };
  const data = (chunk) => {
    if (closed) return;
    if (
      chunk.length > maxChunkBytes ||
      download.writableLength + chunk.length > maxBufferedBytes
    )
      return finish("buffer_limit");
    const accepted = download.write(chunk);
    stats.bytes += chunk.length;
    stats.chunks++;
    stats.lastChunkAt = clock();
    stats.maxWritableBytes = Math.max(
      stats.maxWritableBytes,
      download.writableLength,
    );
    onBytes(chunk.length, download.writableLength);
    if (!accepted && !paused) {
      paused = true;
      stats.pauses++;
      onPause();
      upload.pause();
      download.once("drain", drain);
      deadline = setTimeout(() => finish("backpressure_timeout"), stallMS);
      deadline.unref?.();
    }
  };
  const end = () => finish("ended", true),
    aborted = () => finish("upload_aborted"),
    error = () => finish("stream_error"),
    gone = () => finish("viewer_closed"),
    idle = () => finish("upload_idle");
  upload.on("data", data);
  upload.on("end", end);
  upload.on("aborted", aborted);
  upload.on("error", error);
  upload.setTimeout?.(idleMS, idle);
  download.on("close", gone);
  download.on("error", error);
  return {
    close: finish,
    snapshot: () => ({
      ...stats,
      closed,
      paused,
      bufferedBytes: download.writableLength,
      lastChunkAgeMs:
        stats.lastChunkAt === null
          ? null
          : Math.max(0, clock() - stats.lastChunkAt),
    }),
  };
}
