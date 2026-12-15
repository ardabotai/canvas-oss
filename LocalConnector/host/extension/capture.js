// Owned extension page, never the source tab. Only this tab's tracks are
// encoded. WebCodecs (not MediaRecorder) so the sink can request a keyframe
// after receiver picture loss and lower/raise the video bitrate mid-session.
// Output stays the same live VP8/Opus WebM contract the sink demuxes.

// Cast defaults remain fixed. Cloud thin displays resize before a new WebM.
let WIDTH = 1920;
let HEIGHT = 1080;
function streamSize(display) {
  const w = display.suggestedBackingStore.width,
    h = display.suggestedBackingStore.height;
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    w < 1 ||
    h < 1 ||
    w > 16384 ||
    h > 16384
  )
    throw Error("invalid_display");
  const scale = Math.min(1, 1920 / w, 1080 / h);
  return {
    width: Math.max(2, Math.round((w * scale) / 2) * 2),
    height: Math.max(2, Math.round((h * scale) / 2) * 2),
  };
}
const FRAME_RATE = 30;
const AUDIO_BITRATE = 128_000;
// Ceiling matches the Cast offer. The sink may only lower it, never raise above.
const MAX_VIDEO_BITRATE = 10_000_000;
const MIN_VIDEO_BITRATE = 1_000_000;
// Safety net if a keyframe request is ever lost on the back channel.
const KEYFRAME_INTERVAL_MS = 10_000;
// On-demand keyframes are coalesced so a burst of PLIs costs one keyframe.
const MIN_KEYFRAME_SPACING_MS = 250;
const FLUSH_INTERVAL_MS = 40;
const MAX_CLUSTER_MS = 5_000;
const OPUS_SEEK_PREROLL_NS = 80_000_000;
const CLOCK_CALIBRATION_MS = 2_000;
// Explicit workload choice. Feedback only manages observed LOCAL pressure;
// delivery to the host binding is not proof of receiver presentation/network RTT.
const STREAM_PROFILES = Object.freeze({
  animation: Object.freeze({ fps: 30, bitrate: 10_000_000 }),
  static: Object.freeze({ fps: 5, bitrate: 2_000_000 }),
});
function tuneProfile(state, sample) {
  const ceiling = STREAM_PROFILES[state.profile].fps;
  const pressured =
    sample.queueDrops > 0 || sample.pending > 2 || sample.encodeLatencyMs > 200;
  const good = pressured ? 0 : state.good + 1;
  const bad = pressured ? state.bad + 1 : 0;
  let fps = state.fps,
    reason = state.reason;
  if (bad >= 2) {
    fps = Math.max(2, Math.floor(fps / 2));
    reason = "local_pressure";
  } else if (good >= 5) {
    fps = Math.min(ceiling, fps + (ceiling > 5 ? 5 : 1));
    reason = "local_recovery";
  }
  return {
    ...state,
    fps,
    good: good >= 5 ? 0 : good,
    bad: bad >= 2 ? 0 : bad,
    reason,
  };
}

// ---- Minimal live WebM writer (unknown-size Segment/Cluster, SimpleBlocks).
const ebml = {
  id(id) {
    const out = [];
    for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
    return out;
  },
  size(n) {
    // 8-byte vint keeps the writer simple and valid for any element size.
    const out = [0x01];
    for (let i = 6; i >= 0; i--) out.push(Math.floor(n / 2 ** (8 * i)) & 0xff);
    return out;
  },
  unknownSize: [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  uint(n) {
    const out = [];
    let v = Math.floor(n);
    do {
      out.unshift(v & 0xff);
      v = Math.floor(v / 256);
    } while (v > 0);
    return out;
  },
  float64(x) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, x);
    return [...new Uint8Array(view.buffer)];
  },
  element(id, payload) {
    return [...ebml.id(id), ...ebml.size(payload.length), ...payload];
  },
  str(s) {
    return [...new TextEncoder().encode(s)];
  },
};

function webmHeader({ channels, opusHead, codecDelayNs }) {
  const e = ebml.element;
  const header = e(0x1a45dfa3, [
    ...e(0x4286, ebml.uint(1)),
    ...e(0x42f7, ebml.uint(1)),
    ...e(0x42f2, ebml.uint(4)),
    ...e(0x42f3, ebml.uint(8)),
    ...e(0x4282, ebml.str("webm")),
    ...e(0x4287, ebml.uint(4)),
    ...e(0x4285, ebml.uint(2)),
  ]);
  const info = e(0x1549a966, [
    ...e(0x2ad7b1, ebml.uint(1_000_000)), // 1 ms ticks
    ...e(0x4d80, ebml.str("nova-cast")),
    ...e(0x5741, ebml.str("nova-cast")),
  ]);
  const video = e(0xae, [
    ...e(0xd7, ebml.uint(1)),
    ...e(0x73c5, ebml.uint(1)),
    ...e(0x83, ebml.uint(1)),
    ...e(0x86, ebml.str("V_VP8")),
    ...e(0xe0, [...e(0xb0, ebml.uint(WIDTH)), ...e(0xba, ebml.uint(HEIGHT))]),
  ]);
  const audio = e(0xae, [
    ...e(0xd7, ebml.uint(2)),
    ...e(0x73c5, ebml.uint(2)),
    ...e(0x83, ebml.uint(2)),
    ...e(0x86, ebml.str("A_OPUS")),
    ...e(0x63a2, [...opusHead]),
    ...e(0x56aa, ebml.uint(codecDelayNs)),
    ...e(0x56bb, ebml.uint(OPUS_SEEK_PREROLL_NS)),
    ...e(0xe1, [
      ...e(0xb5, ebml.float64(48_000)),
      ...e(0x9f, ebml.uint(channels)),
    ]),
  ]);
  return Uint8Array.from([
    ...header,
    ...ebml.id(0x18538067),
    ...ebml.unknownSize,
    ...info,
    ...e(0x1654ae6b, [...video, ...audio]),
  ]);
}

// RFC 7845 §5.1 identification header, mapping family 0 (mono/stereo only).
function opusHead(channels, preSkip) {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode("OpusHead"));
  const view = new DataView(head.buffer);
  view.setUint8(8, 1);
  view.setUint8(9, channels);
  view.setUint16(10, preSkip, true);
  view.setUint32(12, 48_000, true);
  view.setInt16(16, 0, true);
  view.setUint8(18, 0);
  return head;
}

// Prefer the encoder's own OpusHead (correct pre-skip); otherwise build one.
function opusHeadFrom(description, channels) {
  if (description) {
    const bytes = new Uint8Array(
      description instanceof ArrayBuffer ? description : description.buffer,
      description.byteOffset ?? 0,
      description.byteLength,
    );
    if (
      bytes.length === 19 &&
      new TextDecoder().decode(bytes.subarray(0, 8)) === "OpusHead" &&
      bytes[9] === channels &&
      bytes[18] === 0
    ) {
      return Uint8Array.from(bytes);
    }
  }
  return opusHead(channels, 0);
}

// Raw track timestamps can use different origins per track (seen in Chrome
// 154), so never compare them directly. Map each track onto one recording
// clock: offset = min(arrival - timestamp) over a calibration window, i.e.
// the lowest observed capture→callback latency. Frozen afterwards so the
// timeline never drifts; early outputs that move backwards are bumped
// monotonic by the muxer. Residual skew is the difference in minimum
// pipeline latency between tracks (lip-sync remains hardware-qualified).
function trackClock(origin, calibrationMs = CLOCK_CALIBRATION_MS) {
  let offset = null;
  let started = null;
  return {
    observe(timestampUs, now = performance.now()) {
      started ??= now;
      if (offset !== null && now - started > calibrationMs) return;
      const candidate = now - origin - timestampUs / 1000;
      offset = offset === null ? candidate : Math.min(offset, candidate);
    },
    map(timestampUs) {
      return timestampUs / 1000 + (offset ?? 0);
    },
  };
}

class LiveWebmMuxer {
  constructor(write) {
    this.write = write;
    this.header = null;
    this.pending = [];
    this.clusterAt = -1;
    this.last = { 1: -1, 2: -1 };
  }

  start(headerFields) {
    this.header = headerFields;
    this.write(webmHeader(headerFields));
    for (const block of this.pending) this.block(...block);
    this.pending = [];
  }

  // Strictly increasing per-track ms; the sink rejects non-monotonic media.
  block(track, timestampMs, key, data) {
    if (!this.header) {
      // Bounded pre-header buffer (first Opus output is ~20-60 ms away).
      if (this.pending.length < 256)
        this.pending.push([track, timestampMs, key, data]);
      return;
    }
    let ts = Math.max(0, Math.round(timestampMs));
    if (ts <= this.last[track]) ts = this.last[track] + 1;
    this.last[track] = ts;
    const isVideoKey = track === 1 && key;
    if (
      this.clusterAt < 0 ||
      isVideoKey ||
      ts - this.clusterAt > MAX_CLUSTER_MS ||
      ts < this.clusterAt
    ) {
      this.clusterAt = ts;
      this.write(
        Uint8Array.from([
          ...ebml.id(0x1f43b675),
          ...ebml.unknownSize,
          ...ebml.element(0xe7, ebml.uint(ts)),
        ]),
      );
    }
    const relative = ts - this.clusterAt;
    const head = Uint8Array.from([
      ...ebml.id(0xa3),
      ...ebml.size(4 + data.byteLength),
      0x80 | track, // 1-byte track vint
      (relative >> 8) & 0xff,
      relative & 0xff,
      key ? 0x80 : 0x00, // no lacing, visible
    ]);
    this.write(head);
    this.write(data);
  }
}

globalThis.startCapture = async (tabId) => {
  globalThis.captureStartupStage = "stream_id";
  const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  globalThis.captureStartupStage = "media_stream";
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: id } },
    video: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: id,
        minWidth: WIDTH,
        maxWidth: WIDTH,
        minHeight: HEIGHT,
        maxHeight: HEIGHT,
        minFrameRate: 5, // Static boards still produce freshness frames for supervision.
        maxFrameRate: FRAME_RATE,
      },
    },
  });
  globalThis.resizeCapture = async (display) => {
    globalThis.rtcSender?.close(undefined, "viewport_changed");
    const size = streamSize(display);
    await stream.getVideoTracks()[0].applyConstraints({
      width: { exact: size.width },
      height: { exact: size.height },
      frameRate: { max: FRAME_RATE },
    });
    WIDTH = size.width;
    HEIGHT = size.height;
    return size;
  };
  globalThis.captureStartupStage = "encoder";
  globalThis.encodeStream(stream);
  globalThis.captureStartupStage = "ready";
};

// Encoder + live WebM writer over any A/V MediaStream. Product input is the
// owned tab capture above; the hardware-free browser test feeds a synthetic
// canvas + WebAudio stream through this same path.
globalThis.encodeStream = (stream) => {
  const stats = {
    encodedBytes: 0,
    deliveredBytes: 0,
    deliveryBitsPerSecond: null,
    videoThrottled: 0,
    lastEncodedFrameAt: 0,
    encodeLatencyMs: null,
    bindingSubmissionLatencyMs: null,
    profile: "animation",
    targetFps: FRAME_RATE,
    tuningReason: "profile",
    receiverRenderedFrames: null,
    receiverDroppedFrames: null,
    endToEndLatencyMs: null,
    processCpuPercent: null,
    audioCaptured: 0,
    videoCaptured: 0,
    lastAudioFrameAt: 0,
    lastVideoFrameAt: 0,
    videoEncoded: 0,
    audioEncoded: 0,
    keyframes: 0,
    keyframeRequests: 0,
    videoDropped: 0,
    videoBitrate: MAX_VIDEO_BITRATE,
  };
  globalThis.captureStats = () => {
    const now = performance.now();
    return {
      ...stats,
      now,
      generation: session?.generation ?? null,
      active: !!session,
      sampledAtUnixMs: Date.now(),
      lastVideoFrameAgeMs: stats.videoCaptured
        ? Math.max(0, now - stats.lastVideoFrameAt)
        : null,
      lastEncodedFrameAgeMs: stats.videoEncoded
        ? Math.max(0, now - stats.lastEncodedFrameAt)
        : null,
      pendingDeliveries: session?.pending ?? 0,
      scope: "encoder_to_host_binding",
      receiverTelemetry: "unknown",
    };
  };
  const fail = (code) => () => {
    globalThis.captureError = code;
  };

  let session = null;
  let selectedProfile = "animation";
  let disposed = false;
  const readers = [];
  const rtc = globalThis.createRtcSender?.(stream, {
    beforeStart: () => {
      if (session) globalThis.stopRecording(session.generation);
    },
    profile: () => STREAM_PROFILES[selectedProfile],
  });
  globalThis.rtcSender = rtc;
  globalThis.rtcCommand = async ({ action, rtcID, sdp, iceServers, iceTransportPolicy }) => {
    if (action === "capabilities")
      return { ok: true, capable: !!rtc?.capable() };
    if (!rtc || disposed) return { ok: false, error: "rtc_unsupported" };
    try {
      if (action === "offer") return { ok: true, ...(await rtc.offer(rtcID, iceServers, iceTransportPolicy)) };
      if (action === "answer")
        return { ok: true, accepted: await rtc.answer(rtcID, sdp) };
      if (action === "stop") return { ok: true, stopped: rtc.close(rtcID) };
      if (action === "stats") return { ok: true, ...(await rtc.stats(rtcID)) };
      if (action === "touch") return { ok: true, accepted: rtc.touch(rtcID) };
      return { ok: false, error: "rtc_invalid_action" };
    } catch (e) {
      return {
        ok: false,
        error: /^rtc_[a-z_]+$/.test(e?.message)
          ? e.message
          : "rtc_operation_failed",
      };
    }
  };

  function videoConfig(bitrate) {
    return {
      codec: "vp8",
      width: WIDTH,
      height: HEIGHT,
      bitrate,
      framerate: STREAM_PROFILES[selectedProfile].fps,
      latencyMode: "realtime",
      bitrateMode: "variable",
    };
  }

  function openSession(generation) {
    const origin = performance.now();
    // Every admitted consumer starts at the offered ceiling; the sink lowers it.
    stats.videoBitrate = STREAM_PROFILES[selectedProfile].bitrate;
    stats.encodedBytes =
      stats.deliveredBytes =
      stats.videoEncoded =
      stats.audioEncoded =
        0;
    stats.videoDropped = stats.videoThrottled = stats.lastEncodedFrameAt = 0;
    stats.deliveryBitsPerSecond =
      stats.encodeLatencyMs =
      stats.bindingSubmissionLatencyMs =
        null;
    stats.profile = selectedProfile;
    stats.targetFps = STREAM_PROFILES[selectedProfile].fps;
    const chunks = [];
    let bytes = 0;
    let pending = 0;
    let chain = Promise.resolve();
    const s = {
      generation,
      closed: false,
      wantKey: true,
      lastKeyAt: -Infinity,
      lastKeyRequestAt: -Infinity,
      bitrate: STREAM_PROFILES[selectedProfile].bitrate,
      pending: 0,
      submitted: new Map(),
      lastAcceptedAt: -Infinity,
      tuning: {
        profile: selectedProfile,
        fps: STREAM_PROFILES[selectedProfile].fps,
        good: 0,
        bad: 0,
        reason: "profile",
      },
      sampleAt: origin,
      sampleBytes: 0,
      sampleDrops: 0,
      videoClock: trackClock(origin),
      audioClock: trackClock(origin),
      audioConfigured: false,
      headerChannels: 0,
    };
    const stopFor = (code) => {
      if (s.closed) return;
      globalThis.captureError = code;
      globalThis.stopRecording(generation);
    };
    s.muxer = new LiveWebmMuxer((part) => {
      chunks.push(part);
      bytes += part.byteLength;
      stats.encodedBytes += part.byteLength;
      if (bytes > 2 * 1024 * 1024) stopFor("capture_backpressure");
    });
    const flush = () => {
      if (s.closed) return;
      const now = performance.now();
      if (now - s.sampleAt >= 1000) {
        stats.deliveryBitsPerSecond = Math.round(
          ((stats.deliveredBytes - s.sampleBytes) * 8000) / (now - s.sampleAt),
        );
        s.tuning = tuneProfile(s.tuning, {
          queueDrops: stats.videoDropped - s.sampleDrops,
          pending,
          encodeLatencyMs: stats.encodeLatencyMs ?? 0,
        });
        stats.targetFps = s.tuning.fps;
        stats.tuningReason = s.tuning.reason;
        s.sampleAt = now;
        s.sampleBytes = stats.deliveredBytes;
        s.sampleDrops = stats.videoDropped;
      }
      if (!chunks.length) return;
      if (pending >= 8) {
        stopFor("capture_backpressure");
        return;
      }
      const joined = new Uint8Array(bytes);
      let at = 0;
      for (const part of chunks.splice(0)) {
        joined.set(part, at);
        at += part.byteLength;
      }
      bytes = 0;
      pending++;
      s.pending = pending;
      const queuedAt = performance.now();
      chain = chain
        .then(async () => {
          if (s.closed) return;
          const parts = [];
          for (let i = 0; i < joined.length; i += 8192)
            parts.push(String.fromCharCode(...joined.subarray(i, i + 8192)));
          await globalThis.deliverChunk({
            generation,
            data: btoa(parts.join("")),
          });
          if (!s.closed) {
            stats.deliveredBytes += joined.byteLength;
            stats.bindingSubmissionLatencyMs = Math.max(
              0,
              performance.now() - queuedAt,
            );
          }
        })
        .catch(() => {
          if (!s.closed) stopFor("capture_pipe_closed");
        })
        .finally(() => {
          pending--;
          s.pending = pending;
        });
    };
    s.timer = setInterval(flush, FLUSH_INTERVAL_MS);
    s.video = new VideoEncoder({
      output(chunk) {
        if (s.closed) return;
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const key = chunk.type === "key";
        if (key) stats.keyframes++;
        stats.videoEncoded++;
        stats.lastEncodedFrameAt = performance.now();
        const submitted = s.submitted.get(chunk.timestamp);
        stats.encodeLatencyMs =
          submitted === undefined
            ? null
            : Math.max(0, stats.lastEncodedFrameAt - submitted);
        s.submitted.delete(chunk.timestamp);
        s.muxer.block(1, s.videoClock.map(chunk.timestamp), key, data);
      },
      error: () => stopFor("capture_encoder_failed"),
    });
    s.video.configure(videoConfig(s.bitrate));
    s.audio = new AudioEncoder({
      output(chunk, metadata) {
        if (s.closed) return;
        if (!s.muxer.header) {
          const description = metadata?.decoderConfig?.description;
          const head = opusHeadFrom(description, s.headerChannels);
          const preSkip = new DataView(head.buffer).getUint16(10, true);
          s.muxer.start({
            channels: s.headerChannels,
            opusHead: head,
            codecDelayNs: Math.round((preSkip * 1e9) / 48_000),
          });
        }
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        stats.audioEncoded++;
        s.muxer.block(2, s.audioClock.map(chunk.timestamp), true, data);
      },
      error: () => stopFor("capture_encoder_failed"),
    });
    s.close = () => {
      if (s.closed) return;
      s.closed = true;
      clearInterval(s.timer);
      chunks.length = 0;
      bytes = 0;
      s.submitted.clear();
      for (const encoder of [s.video, s.audio]) {
        try {
          if (encoder.state !== "closed") encoder.close();
        } catch {}
      }
    };
    return s;
  }

  function encodeVideo(frame) {
    const s = session;
    if (!s || s.closed || s.video.state !== "configured") return;
    const now = performance.now();
    if (!s.wantKey && now - s.lastAcceptedAt < 1000 / s.tuning.fps - 1) {
      stats.videoThrottled++;
      return;
    }
    // Realtime: never queue stale frames. Drop input, not encoded deltas.
    if (s.video.encodeQueueSize > 2) {
      stats.videoDropped++;
      return;
    }
    s.videoClock.observe(frame.timestamp);
    const keyFrame = s.wantKey || now - s.lastKeyAt >= KEYFRAME_INTERVAL_MS;
    if (keyFrame) {
      s.wantKey = false;
      s.lastKeyAt = now;
    }
    s.lastAcceptedAt = now;
    // Encoder queue is bounded above; do not retain timestamps after bad output.
    if (s.submitted.size >= 64) s.submitted.clear();
    s.submitted.set(frame.timestamp, now);
    s.video.encode(frame, { keyFrame });
  }

  function encodeAudio(data) {
    const s = session;
    if (!s || s.closed) return;
    if (!s.audioConfigured) {
      const channels = Math.min(2, data.numberOfChannels);
      if (channels !== data.numberOfChannels) {
        globalThis.captureError = "capture_audio_layout_unsupported";
        globalThis.stopRecording(s.generation);
        return;
      }
      s.headerChannels = channels;
      s.audio.configure({
        codec: "opus",
        sampleRate: data.sampleRate,
        numberOfChannels: channels,
        bitrate: AUDIO_BITRATE,
        opus: { frameDuration: 20_000, format: "opus" },
      });
      s.audioConfigured = true;
    }
    s.audioClock.observe(data.timestamp);
    if (s.audio.state === "configured") s.audio.encode(data);
  }

  // One reader per track: freshness stats always, encoding only while a
  // consumer is admitted.
  async function pump(track, kind) {
    const reader = new MediaStreamTrackProcessor({
      track,
    }).readable.getReader();
    readers.push(reader);
    while (!disposed) {
      const { value, done } = await reader.read();
      if (done) {
        if (disposed) return;
        throw Error("track ended");
      }
      stats[kind + "Captured"]++;
      stats[kind === "audio" ? "lastAudioFrameAt" : "lastVideoFrameAt"] =
        performance.now();
      try {
        if (kind === "video") encodeVideo(value);
        else encodeAudio(value);
      } finally {
        value.close();
      }
    }
  }
  pump(stream.getAudioTracks()[0], "audio").catch(fail("capture_track_failed"));
  pump(stream.getVideoTracks()[0], "video").catch(fail("capture_track_failed"));

  globalThis.stopRecording = (expected) => {
    if (!session || expected !== session.generation) return;
    session.close();
    session = null;
  };
  globalThis.startRecording = (next) => {
    if (disposed || !Number.isSafeInteger(next) || next < 0) return false;
    rtc?.close(undefined, "https_fallback");
    if (session) globalThis.stopRecording(session.generation);
    globalThis.captureError = null;
    session = openSession(next);
    return true;
  };
  globalThis.setStreamProfile = (profile) => {
    if (!Object.hasOwn(STREAM_PROFILES, profile) || disposed) return false;
    selectedProfile = profile;
    rtc?.applyProfile().catch(() => {}); // The sender fences cleanup to its own attempt.
    stats.profile = profile;
    stats.targetFps = STREAM_PROFILES[profile].fps;
    if (session) {
      session.tuning = {
        profile,
        fps: STREAM_PROFILES[profile].fps,
        good: 0,
        bad: 0,
        reason: "profile",
      };
      // Never override a lower receiver-requested ceiling.
      globalThis.setVideoBitrate(
        session.generation,
        session.receiverBitrate ?? MAX_VIDEO_BITRATE,
      );
    }
    return true;
  };
  globalThis.disposeCapture = async () => {
    disposed = true;
    rtc?.close(undefined, "capture_closed");
    if (session) globalThis.stopRecording(session.generation);
    await Promise.allSettled(readers.map((reader) => reader.cancel()));
    stream.getTracks().forEach((track) => track.stop());
  };
  // Back channel from the Cast sink (via the host): receiver picture loss.
  globalThis.requestKeyFrame = (expected) => {
    const s = session;
    if (!s || expected !== s.generation) return false;
    stats.keyframeRequests++;
    const now = performance.now();
    if (now - s.lastKeyRequestAt >= MIN_KEYFRAME_SPACING_MS) {
      s.lastKeyRequestAt = now;
      s.wantKey = true;
    }
    return true;
  };
  // Back channel: congestion control. Clamped to the offered ceiling.
  globalThis.setVideoBitrate = (expected, bitsPerSecond) => {
    const s = session;
    if (!s || expected !== s.generation || !Number.isFinite(bitsPerSecond))
      return false;
    const bitrate = Math.round(
      Math.min(
        STREAM_PROFILES[selectedProfile].bitrate,
        Math.max(MIN_VIDEO_BITRATE, bitsPerSecond),
      ),
    );
    s.receiverBitrate = Math.min(
      MAX_VIDEO_BITRATE,
      Math.max(MIN_VIDEO_BITRATE, bitsPerSecond),
    );
    if (bitrate === s.bitrate || s.video.state !== "configured") return true;
    s.bitrate = bitrate;
    stats.videoBitrate = bitrate;
    s.video.configure(videoConfig(bitrate));
    // A reconfigure may reset the encoder's reference state.
    s.wantKey = true;
    return true;
  };
};

// Exposed for the hardware-free muxer test (no Chrome APIs needed).
globalThis.__novaCaptureTesting = {
  LiveWebmMuxer,
  webmHeader,
  opusHead,
  opusHeadFrom,
  trackClock,
  streamSize,
  STREAM_PROFILES,
  tuneProfile,
};
