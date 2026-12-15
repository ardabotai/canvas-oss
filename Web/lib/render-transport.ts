// Transport carries the focused component only. Pairing and durable workspace
// writes stay with the original screen.
export const webm = "video/webm;codecs=vp8,opus";
export const videoOnly = "video/webm;codecs=vp8";

/** Timing and size budgets for the browser side of the render stream. */
export type TransportConfig = Readonly<{
  /** Max wait for ICE gathering before sending whatever candidates exist. */
  iceGatherTimeoutMs: number;
  /** Max wait for WebRTC to deliver a first frame before asking for WebM relay. */
  webrtcFallbackMs: number;
  /** Playback that stops advancing this long (while visible) fails the stream. */
  stallTimeoutMs: number;
  /** How often playback progress is sampled. */
  stallCheckIntervalMs: number;
  /** Relay fallback: MediaRecorder video bitrate. */
  recorderBitsPerSecond: number;
  /** Relay fallback: MediaRecorder timeslice per chunk. */
  recorderTimesliceMs: number;
  /** Sender closes rather than queue more than this on the socket. */
  maxSendBufferedBytes: number;
  /** Receiver fails rather than queue more than this ahead of MSE. */
  maxReceiveQueueBytes: number;
  /** Seconds behind the live edge before jumping forward. */
  maxLiveLatencySec: number;
  /** Seconds behind the live edge to land after a jump. */
  liveEdgeOffsetSec: number;
  /** Seconds of buffered history that triggers trimming. */
  bufferTrimThresholdSec: number;
  /** Seconds of history kept behind currentTime after trimming. */
  bufferRetainSec: number;
}>;

export const DEFAULT_TRANSPORT_CONFIG: TransportConfig = Object.freeze({
  iceGatherTimeoutMs: 1800,
  webrtcFallbackMs: 4500,
  stallTimeoutMs: 8500,
  stallCheckIntervalMs: 1500,
  recorderBitsPerSecond: 3_500_000,
  recorderTimesliceMs: 150,
  maxSendBufferedBytes: 3_000_000,
  maxReceiveQueueBytes: 5_000_000,
  maxLiveLatencySec: 2,
  liveEdgeOffsetSec: 0.3,
  bufferTrimThresholdSec: 20,
  bufferRetainSec: 6,
});

/** Merge overrides onto the defaults, rejecting non-positive or non-finite values. */
export function resolveTransportConfig(
  overrides: Partial<TransportConfig> = {},
): TransportConfig {
  const merged: Record<string, number> = { ...DEFAULT_TRANSPORT_CONFIG };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in DEFAULT_TRANSPORT_CONFIG))
      throw new TypeError(`Unknown render transport setting: ${key}`);
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      throw new RangeError(
        `Render transport ${key} must be a positive number.`,
      );
    merged[key] = value;
  }
  const config = merged as TransportConfig;
  if (config.liveEdgeOffsetSec >= config.maxLiveLatencySec)
    throw new RangeError("liveEdgeOffsetSec must be below maxLiveLatencySec.");
  if (config.bufferRetainSec >= config.bufferTrimThresholdSec)
    throw new RangeError(
      "bufferRetainSec must be below bufferTrimThresholdSec.",
    );
  return Object.freeze(config);
}
export function renderSocket() {
  const ws = new WebSocket(
    location.origin.replace(/^http/, "ws") + "/render-socket",
  );
  ws.binaryType = "arraybuffer";
  return ws;
}
export function send(ws: WebSocket, data: object) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
export async function description(
  pc: RTCPeerConnection,
  offer: boolean,
  iceGatherTimeoutMs = DEFAULT_TRANSPORT_CONFIG.iceGatherTimeoutMs,
) {
  await pc.setLocalDescription(
    offer ? await pc.createOffer() : await pc.createAnswer(),
  );
  if (pc.iceGatheringState !== "complete")
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", check);
        resolve();
      };
      const timer = setTimeout(done, iceGatherTimeoutMs);
      const check = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      pc.addEventListener("icegatheringstatechange", check);
      check();
    });
  if (!pc.localDescription?.sdp.includes("a=candidate:"))
    throw Error("No direct route");
  return pc.localDescription;
}
export function sender(
  ws: WebSocket,
  stream: MediaStream,
  config: TransportConfig = DEFAULT_TRANSPORT_CONFIG,
) {
  let recorder: MediaRecorder | undefined,
    pc: RTCPeerConnection | undefined,
    stopped = false;
  function fallback() {
    if (stopped || recorder) return;
    pc?.close();
    pc = undefined;
    const mimeType = stream.getAudioTracks().length ? webm : videoOnly;
    try {
      recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: config.recorderBitsPerSecond,
      });
      recorder.onerror = () => ws.close();
      recorder.ondataavailable = ({ data }) => {
        if (stopped || !data.size) return;
        if (
          ws.bufferedAmount > config.maxSendBufferedBytes ||
          ws.readyState !== WebSocket.OPEN
        )
          return ws.close();
        ws.send(data);
      };
      send(ws, { type: "codec", mimeType });
      recorder.start(config.recorderTimesliceMs);
    } catch {
      ws.close();
    }
  }
  return {
    async start() {
      try {
        pc = new RTCPeerConnection({ iceServers: [] });
        for (const track of stream.getTracks()) pc.addTrack(track, stream);
        const sdp = await description(pc, true, config.iceGatherTimeoutMs);
        if (pc && !stopped) send(ws, { type: "offer", sdp });
      } catch {
        fallback();
      }
    },
    answer(sdp: RTCSessionDescriptionInit) {
      void pc?.setRemoteDescription(sdp).catch(fallback);
    },
    fallback,
    stop() {
      stopped = true;
      pc?.close();
      if (recorder?.state === "recording") recorder.stop();
    },
  };
}

export function receiver(
  ws: WebSocket,
  video: HTMLVideoElement,
  first: (transport: string) => void,
  config: TransportConfig = DEFAULT_TRANSPORT_CONFIG,
) {
  let pc: RTCPeerConnection | undefined,
    source: MediaSource | undefined,
    buffer: SourceBuffer | undefined;
  let url = "",
    queue: ArrayBuffer[] = [],
    bytes = 0,
    stopped = false,
    playing = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTime = -1,
    advanced = performance.now();
  const fallback = () => {
    if (stopped || source || playing) return;
    clearTimeout(fallbackTimer);
    pc?.close();
    pc = undefined;
    send(ws, { type: "fallback" });
  };
  const failed = () => ws.close();
  const play = () => {
    video.muted = true;
    video.onerror = failed;
    const seen = () => {
      if (stopped || playing || !video.videoWidth) return;
      playing = true;
      clearTimeout(fallbackTimer);
      first(source ? "relay" : "webrtc");
    };
    if (typeof video.requestVideoFrameCallback === "function")
      video.requestVideoFrameCallback(seen);
    else video.onplaying = seen;
    void video.play().catch((e) => {
      if (!stopped && e.name !== "AbortError") failed();
    });
  };
  const clock = setInterval(() => {
    if (video.currentTime !== lastTime) {
      lastTime = video.currentTime;
      advanced = performance.now();
    }
    if (
      playing &&
      document.visibilityState === "visible" &&
      performance.now() - advanced > config.stallTimeoutMs
    )
      failed();
  }, config.stallCheckIntervalMs);
  function pump() {
    if (!buffer || buffer.updating || stopped) return;
    try {
      const end = buffer.buffered.length
        ? buffer.buffered.end(buffer.buffered.length - 1)
        : 0;
      if (end - video.currentTime > config.maxLiveLatencySec)
        video.currentTime = end - config.liveEdgeOffsetSec;
      if (
        buffer.buffered.length &&
        video.currentTime - buffer.buffered.start(0) >
          config.bufferTrimThresholdSec
      ) {
        buffer.remove(0, video.currentTime - config.bufferRetainSec);
        return;
      }
      const chunk = queue.shift();
      if (chunk) {
        bytes -= chunk.byteLength;
        buffer.appendBuffer(chunk);
      }
    } catch {
      failed();
    }
  }
  return {
    async offer(sdp: RTCSessionDescriptionInit) {
      try {
        const peer = (pc = new RTCPeerConnection({ iceServers: [] }));
        peer.ontrack = (e) => {
          if (pc === peer && !video.srcObject) {
            video.srcObject = e.streams[0];
            play();
          }
        };
        fallbackTimer = setTimeout(fallback, config.webrtcFallbackMs);
        await peer.setRemoteDescription(sdp);
        const answer = await description(
          peer,
          false,
          config.iceGatherTimeoutMs,
        );
        if (pc === peer) send(ws, { type: "answer", sdp: answer });
      } catch {
        fallback();
      }
    },
    codec(mimeType: string) {
      if (
        source ||
        ![webm, videoOnly].includes(mimeType) ||
        !window.MediaSource?.isTypeSupported(mimeType)
      )
        return failed();
      clearTimeout(fallbackTimer);
      pc?.close();
      pc = undefined;
      video.srcObject = null;
      source = new MediaSource();
      source.onsourceopen = () => {
        if (stopped || buffer) return;
        try {
          buffer = source!.addSourceBuffer(mimeType);
          buffer.onupdateend = pump;
          buffer.onerror = failed;
          pump();
        } catch {
          failed();
        }
      };
      video.src = url = URL.createObjectURL(source);
      play();
    },
    chunk(data: ArrayBuffer) {
      bytes += data.byteLength;
      if (!source || bytes > config.maxReceiveQueueBytes) return failed();
      queue.push(data);
      pump();
    },
    stop() {
      stopped = true;
      clearTimeout(fallbackTimer);
      clearInterval(clock);
      pc?.close();
      video.onerror = video.onplaying = null;
      video.pause();
      video.srcObject = null;
      video.removeAttribute("src");
      video.load();
      if (url) URL.revokeObjectURL(url);
      queue = [];
    },
  };
}
