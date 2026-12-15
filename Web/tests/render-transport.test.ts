import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_TRANSPORT_CONFIG,
  resolveTransportConfig,
  description,
  sender,
  receiver,
  type TransportConfig,
} from "../lib/render-transport";

const OPEN = 1;

class FakePeer extends EventTarget {
  iceGatheringState: RTCIceGatheringState = "gathering";
  localDescription: { type: string; sdp: string } | null = null;
  closed = false;
  private sdp: string;
  constructor(
    sdp = "v=0\r\na=candidate:1 1 udp 1 127.0.0.1 9 typ host\r\n",
  ) {
    super();
    this.sdp = sdp;
  }
  async createOffer() {
    return { type: "offer", sdp: this.sdp };
  }
  async createAnswer() {
    return { type: "answer", sdp: this.sdp };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription() {}
  addTrack() {}
  close() {
    this.closed = true;
  }
  completeGathering() {
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
}

const fakeSocket = () => ({
  readyState: OPEN,
  bufferedAmount: 0,
  sent: [] as unknown[],
  closed: false,
  send(data: unknown) {
    this.sent.push(data);
  },
  close() {
    this.closed = true;
  },
});
type FakeSocket = ReturnType<typeof fakeSocket>;
const asSocket = (s: FakeSocket) => s as unknown as WebSocket;
const messages = (s: FakeSocket) =>
  s.sent
    .filter((m) => typeof m === "string")
    .map((m) => JSON.parse(m as string));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", { OPEN });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("resolveTransportConfig", () => {
  it("defaults to the documented budgets", () => {
    expect(resolveTransportConfig()).toEqual(DEFAULT_TRANSPORT_CONFIG);
    expect(DEFAULT_TRANSPORT_CONFIG.iceGatherTimeoutMs).toBe(1800);
  });
  it("accepts overrides and rejects invalid or inconsistent values", () => {
    expect(
      resolveTransportConfig({ iceGatherTimeoutMs: 500 }).iceGatherTimeoutMs,
    ).toBe(500);
    for (const bad of [0, -1, Number.NaN, Infinity])
      expect(() => resolveTransportConfig({ stallTimeoutMs: bad })).toThrow(
        RangeError,
      );
    expect(() =>
      resolveTransportConfig({
        nope: 1,
      } as unknown as Partial<TransportConfig>),
    ).toThrow(TypeError);
    expect(() => resolveTransportConfig({ liveEdgeOffsetSec: 3 })).toThrow(
      RangeError,
    );
    expect(() => resolveTransportConfig({ bufferRetainSec: 25 })).toThrow(
      RangeError,
    );
  });
});

describe("description (ICE gathering)", () => {
  it("returns immediately when gathering is already complete", async () => {
    const pc = new FakePeer();
    pc.iceGatheringState = "complete";
    await expect(
      description(pc as unknown as RTCPeerConnection, true),
    ).resolves.toMatchObject({ type: "offer" });
  });

  it("resolves as soon as gathering completes, before the timeout", async () => {
    const pc = new FakePeer();
    const result = description(pc as unknown as RTCPeerConnection, false, 1000);
    await vi.advanceTimersByTimeAsync(10);
    pc.completeGathering();
    await expect(result).resolves.toMatchObject({ type: "answer" });
  });

  it("gives up waiting after the injected timeout and uses partial candidates", async () => {
    const pc = new FakePeer();
    let settled = false;
    const result = description(
      pc as unknown as RTCPeerConnection,
      true,
      250,
    ).then((d) => {
      settled = true;
      return d;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeTruthy();
  });

  it("throws when no candidate was gathered", async () => {
    const pc = new FakePeer("v=0\r\n");
    pc.iceGatheringState = "complete";
    await expect(
      description(pc as unknown as RTCPeerConnection, true),
    ).rejects.toThrow("No direct route");
  });
});

describe("sender", () => {
  let recorders: FakeRecorder[];
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: { size: number } }) => void;
    onerror?: () => void;
    timeslice?: number;
    stream: unknown;
    options: { mimeType: string; videoBitsPerSecond: number };
    constructor(
      stream: unknown,
      options: { mimeType: string; videoBitsPerSecond: number },
    ) {
      this.stream = stream;
      this.options = options;
      recorders.push(this);
    }
    start(timeslice: number) {
      this.state = "recording";
      this.timeslice = timeslice;
    }
    stop() {
      this.state = "inactive";
    }
  }
  const stream = (audio: boolean) =>
    ({
      getTracks: () => [],
      getAudioTracks: () => (audio ? [{}] : []),
    }) as unknown as MediaStream;

  beforeEach(() => {
    recorders = [];
    vi.stubGlobal("MediaRecorder", FakeRecorder);
  });

  it("falls back to MediaRecorder with the injected bitrate and timeslice", () => {
    const ws = fakeSocket();
    const config = resolveTransportConfig({
      recorderBitsPerSecond: 1000,
      recorderTimesliceMs: 50,
    });
    sender(asSocket(ws), stream(false), config).fallback();
    expect(recorders).toHaveLength(1);
    expect(recorders[0].options).toEqual({
      mimeType: "video/webm;codecs=vp8",
      videoBitsPerSecond: 1000,
    });
    expect(recorders[0].timeslice).toBe(50);
    expect(messages(ws)).toEqual([
      { type: "codec", mimeType: "video/webm;codecs=vp8" },
    ]);
  });

  it("includes opus when the stream has audio and only falls back once", () => {
    const ws = fakeSocket();
    const s = sender(asSocket(ws), stream(true));
    s.fallback();
    s.fallback();
    expect(recorders).toHaveLength(1);
    expect(recorders[0].options.mimeType).toBe("video/webm;codecs=vp8,opus");
  });

  it("closes the socket instead of queueing beyond maxSendBufferedBytes", () => {
    const ws = fakeSocket();
    sender(
      asSocket(ws),
      stream(false),
      resolveTransportConfig({ maxSendBufferedBytes: 100 }),
    ).fallback();
    const blob = { size: 10 };
    recorders[0].ondataavailable!({ data: blob });
    expect(ws.sent).toContain(blob);
    ws.bufferedAmount = 101;
    recorders[0].ondataavailable!({ data: blob });
    expect(ws.closed).toBe(true);
  });

  it("closes the socket when MediaRecorder cannot start", () => {
    vi.stubGlobal(
      "MediaRecorder",
      class {
        constructor() {
          throw new Error("unsupported");
        }
      },
    );
    const ws = fakeSocket();
    sender(asSocket(ws), stream(false)).fallback();
    expect(ws.closed).toBe(true);
  });

  it("falls back when the WebRTC offer cannot be produced", async () => {
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends FakePeer {
        constructor() {
          super("v=0\r\n");
          this.iceGatheringState = "complete";
        }
      },
    );
    const ws = fakeSocket();
    await sender(asSocket(ws), stream(false)).start();
    expect(recorders).toHaveLength(1);
  });
});

describe("receiver", () => {
  const video = () =>
    ({
      muted: false,
      currentTime: 0,
      videoWidth: 0,
      play: vi.fn(async () => {}),
      pause: vi.fn(),
      load: vi.fn(),
      removeAttribute: vi.fn(),
    }) as unknown as HTMLVideoElement;

  beforeEach(() => {
    vi.stubGlobal("performance", { now: () => Date.now() });
    vi.stubGlobal("document", { visibilityState: "visible" });
  });

  it("asks the host for WebM relay when WebRTC shows no frame within webrtcFallbackMs", async () => {
    vi.stubGlobal(
      "RTCPeerConnection",
      class extends FakePeer {
        constructor() {
          super();
          this.iceGatheringState = "complete";
        }
      },
    );
    const ws = fakeSocket();
    const r = receiver(
      asSocket(ws),
      video(),
      () => {},
      resolveTransportConfig({ webrtcFallbackMs: 300 }),
    );
    await r.offer({ type: "offer", sdp: "v=0" });
    expect(messages(ws).map((m) => m.type)).toEqual(["answer"]);
    await vi.advanceTimersByTimeAsync(300);
    expect(messages(ws).map((m) => m.type)).toEqual(["answer", "fallback"]);
    r.stop();
  });

  it("fails on video chunks that arrive before a codec", () => {
    const ws = fakeSocket();
    const r = receiver(asSocket(ws), video(), () => {});
    r.chunk(new ArrayBuffer(8));
    expect(ws.closed).toBe(true);
    r.stop();
  });

  it("rejects codecs outside the allowlist", () => {
    const ws = fakeSocket();
    const r = receiver(asSocket(ws), video(), () => {});
    r.codec("video/mp4");
    expect(ws.closed).toBe(true);
    r.stop();
  });

  it("does not fail a stream that has not started playing, however long it waits", async () => {
    const ws = fakeSocket();
    const r = receiver(
      asSocket(ws),
      video(),
      () => {},
      resolveTransportConfig({ stallTimeoutMs: 100, stallCheckIntervalMs: 10 }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(ws.closed).toBe(false);
    r.stop();
  });
});
