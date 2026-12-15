// Private extension-only sender. Bearer tokens/signaling HTTP stay in native code.
// Ephemeral TURN credentials stay in this private extension, never authored pages.
// No external ICE defaults, data channels or WebM wrapping.
(() => {
  const validID = (value) =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const boundedSDP = (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).length <= 131072;
  const integer = (value) =>
    Number.isSafeInteger(value) && value >= 0 ? value : null;
  const duration = (value) =>
    Number.isFinite(value) && value >= 0 && value <= 60000 ? value : null;
  const candidateType = (value) =>
    ["host", "srflx", "prflx", "relay"].includes(value) ? value : null;
  // Summarize negotiated transport structure without returning SDP identifiers,
  // credentials, fingerprints, candidate addresses or ports.
  const descriptionShape = (description) => {
    if (!description?.sdp || !boundedSDP(description.sdp)) return null;
    const lines = description.sdp.split(/\r?\n/);
    const bundle = lines.find((line) => line.startsWith("a=group:BUNDLE "))?.slice(15).split(/\s+/) || [];
    const sections = []; let section; let sessionUfrag = false, sessionPwd = false;
    for (const line of lines) {
      if (line.startsWith("m=")) {
        if (sections.length >= 8) break;
        const fields = line.slice(2).split(/\s+/);
        section = { kind: ["audio", "video", "application"].includes(fields[0]) ? fields[0] : null,
          portZero: fields[1] === "0", bundleOnly: false, mid: null, candidates: 0, udp: 0, tcp: 0, relay: 0, srflx: 0,
          credentialsPresent: false, ufrag: sessionUfrag, pwd: sessionPwd, endOfCandidates: false };
        sections.push(section);
      } else if (section) {
        if (line === "a=bundle-only") section.bundleOnly = true;
        if (line.startsWith("a=mid:")) section.mid = line.slice(6);
        if (line.startsWith("a=ice-ufrag:")) section.ufrag = line.length > 12;
        if (line.startsWith("a=ice-pwd:")) section.pwd = line.length > 10;
        if (line === "a=end-of-candidates") section.endOfCandidates = true;
        if (line.startsWith("a=candidate:")) {
          section.candidates++;
          if (/\styp relay(?:\s|$)/.test(line)) section.relay++;
          if (/\styp srflx(?:\s|$)/.test(line)) section.srflx++;
          const protocol = line.split(/\s+/)[2]?.toLowerCase();
          if (protocol === "udp") section.udp++;
          if (protocol === "tcp") section.tcp++;
        }
      } else {
        if (line.startsWith("a=ice-ufrag:")) sessionUfrag = line.length > 12;
        if (line.startsWith("a=ice-pwd:")) sessionPwd = line.length > 10;
      }
    }
    return { bundleMembers: Math.min(bundle.length, 8), sections: sections.map(({mid, ufrag, pwd, ...safe}) =>
      ({...safe, credentialsPresent: ufrag && pwd, bundled: mid !== null && bundle.includes(mid), bundleMaster: mid !== null && bundle[0] === mid})) };
  };
  const fail = (code) => {
    throw Error(code);
  };
  globalThis.createRtcSender = (
    stream,
    {
      beforeStart = () => {},
      profile = () => ({ fps: 30, bitrate: 10000000 }),
    } = {},
  ) => {
    let current = null,
      last = null;
    const capable = () =>
      typeof RTCPeerConnection === "function" &&
      typeof RTCRtpSender === "function" &&
      stream.getAudioTracks().length > 0 &&
      stream.getVideoTracks().length > 0;
    const close = (id, reason = "closed") => {
      const a = current;
      if (!a || (id !== undefined && id !== a.id)) return false;
      current = null;
      clearTimeout(a.deadline);
      clearTimeout(a.lease);
      clearTimeout(a.disconnected);
      a.cancelGather?.();
      a.pc.onconnectionstatechange = null;
      a.pc.close();
      // Shared capture tracks belong to the host, not this transport attempt.
      last = { rtcID: a.id, state: "closed", reason };
      return true;
    };
    const assertCurrent = (a) => {
      if (current !== a) fail("rtc_stale_attempt");
    };
    const applyProfile = async () => {
      const a = current;
      if (!a) return;
      try {
        const limits = profile();
        for (const sender of a.pc.getSenders()) {
          if (!sender.track) continue;
          const p = sender.getParameters();
          p.encodings = p.encodings?.length ? p.encodings : [{}];
          for (const encoding of p.encodings) {
            encoding.maxBitrate =
              sender.track.kind === "video" ? limits.bitrate : 128000;
            if (sender.track.kind === "video")
              encoding.maxFramerate = limits.fps;
          }
          if (sender.track.kind === "video")
            p.degradationPreference = "maintain-resolution";
          await sender.setParameters(p);
          assertCurrent(a);
        }
      } catch (error) {
        if (current === a) close(a.id, "profile_failed");
        throw error;
      }
    };
    const touch = (id) => {
      const a = current;
      if (!a || a.id !== id) return false;
      clearTimeout(a.lease);
      a.lease = setTimeout(() => close(id, "signaling_timeout"), 35000);
      return true;
    };
    const iceConfiguration = (input) => {
      if (input == null) return [];
      if (!Array.isArray(input) || input.length > 5) fail("rtc_invalid_ice");
      return input.map((server) => {
        if (!server || !Array.isArray(server.urls) || !server.urls.length || server.urls.length > 4)
          fail("rtc_invalid_ice");
        const urls = server.urls.map((url) => {
          if (typeof url !== "string" || url.length > 512 ||
              !/^(stun|stuns|turn|turns):([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?(\?transport=(udp|tcp))?$/.test(url))
            fail("rtc_invalid_ice");
          return url;
        });
        const turn = urls.some(url => url.startsWith("turn"));
        if (!turn) return {urls};
        if (![server.username,server.credential].every(v => typeof v === "string" && /^[\x21-\x7e]{1,256}$/.test(v)))
          fail("rtc_invalid_ice");
        return {urls, username:server.username, credential:server.credential};
      });
    };
    const offer = async (id, iceServers, iceTransportPolicy) => {
      iceTransportPolicy ??= "all";
      if (!["all", "relay"].includes(iceTransportPolicy)) fail("rtc_invalid_ice");
      if (!validID(id)) fail("rtc_invalid_id");
      if (!capable()) fail("rtc_unsupported");
      if (current?.id === id) {
        if (current.offer) return { rtcID: id, sdp: current.offer };
        fail("rtc_offer_pending");
      }
      const servers = iceConfiguration(iceServers);
      close(undefined, "reconfigured");
      beforeStart();
      const a = {
        id,
        pc: new RTCPeerConnection({
          iceServers: servers,
          iceTransportPolicy,
          bundlePolicy: "max-bundle",
        }),
        started: performance.now(),
        offer: null,
        answer: null,
        connectedAt: null,
      };
      current = a;
      last = null;
      a.deadline = setTimeout(() => close(id, "negotiation_timeout"), 15000);
      touch(id);
      a.pc.onconnectionstatechange = () => {
        if (current !== a) return;
        if (a.pc.connectionState === "connected") {
          a.connectedAt ??= performance.now();
          clearTimeout(a.deadline);
          clearTimeout(a.disconnected);
        } else if (
          a.pc.connectionState === "failed" ||
          a.pc.connectionState === "closed"
        )
          close(id, "connection_failed");
        else if (a.pc.connectionState === "disconnected") {
          clearTimeout(a.disconnected);
          a.disconnected = setTimeout(
            () => close(id, "connection_failed"),
            2500,
          );
        }
      };
      try {
        for (const track of stream.getTracks()) {
          if (!["audio", "video"].includes(track.kind)) continue;
          const t = a.pc.addTransceiver(track, {
            direction: "sendonly",
            streams: [stream],
          });
          const mime = track.kind === "video" ? "video/vp8" : "audio/opus";
          const codecs =
            RTCRtpSender.getCapabilities(track.kind)?.codecs.filter(
              (c) => c.mimeType.toLowerCase() === mime,
            ) || [];
          if (!codecs.length) fail("rtc_codec_unsupported");
          t.setCodecPreferences(codecs);
        }
        await a.pc.setLocalDescription(await a.pc.createOffer());
        assertCurrent(a);
        await new Promise((resolve, reject) => {
          let timer;
          const done = () => {
            clearTimeout(timer);
            a.pc.removeEventListener("icegatheringstatechange", changed);
            a.cancelGather = null;
            resolve();
          };
          const changed = () => {
            if (a.pc.iceGatheringState === "complete") done();
          };
          a.cancelGather = () => {
            clearTimeout(timer);
            a.pc.removeEventListener("icegatheringstatechange", changed);
            reject(Error("rtc_stale_attempt"));
          };
          timer = setTimeout(done, servers.length ? 5000 : 3000);
          a.pc.addEventListener("icegatheringstatechange", changed);
          changed();
        });
        assertCurrent(a);
        const sdp = a.pc.localDescription?.sdp;
        if (!boundedSDP(sdp) || !sdp.includes("a=candidate:"))
          fail("rtc_ice_unavailable");
        a.offer = sdp;
        return { rtcID: id, sdp };
      } catch (e) {
        if (current === a) close(id, "offer_failed");
        throw Error(
          [
            "rtc_stale_attempt",
            "rtc_codec_unsupported",
            "rtc_ice_unavailable",
          ].includes(e?.message)
            ? e.message
            : "rtc_offer_failed",
        );
      }
    };
    const answer = async (id, sdp) => {
      const a = current;
      if (!a || a.id !== id) fail("rtc_stale_attempt");
      if (!boundedSDP(sdp)) fail("rtc_invalid_sdp");
      if (a.answer) {
        if (a.answer === sdp) return true;
        fail("rtc_answer_conflict");
      }
      try {
        await a.pc.setRemoteDescription({ type: "answer", sdp });
        assertCurrent(a);
        a.answer = sdp;
        await applyProfile();
        return true;
      } catch (e) {
        if (current === a) close(id, "answer_failed");
        throw Error(
          e?.message === "rtc_stale_attempt"
            ? "rtc_stale_attempt"
            : "rtc_answer_failed",
        );
      }
    };
    const stats = async (id) => {
      const a = current;
      if (!a || a.id !== id)
        return {
          rtcID: id,
          state: "closed",
          stats: null,
          reason: last?.rtcID === id ? last.reason : "rtc_stale_attempt",
        };
      const report = await a.pc.getStats();
      assertCurrent(a);
      const result = {
        state: ["new", "connecting", "connected", "failed", "closed"].includes(
          a.pc.connectionState,
        )
          ? a.pc.connectionState
          : "connecting",
        localCandidateType: null,
        remoteCandidateType: null,
        candidateProtocol: null,
        bytesSent: 0,
        bytesReceived: 0,
        framesEncoded: null,
        framesDecoded: null,
        framesRendered: null,
        framesDropped: null,
        audioPacketsReceived: null,
        currentRoundTripTimeMs: null,
        jitterMs: null,
        sampleAgeMs: 0,
        negotiationMs:
          a.connectedAt === null ? null : duration(a.connectedAt - a.started),
      };
      let pair;
      report.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId)
          pair = report.get(r.selectedCandidatePairId);
        if (r.type === "outbound-rtp" && !r.isRemote) {
          result.bytesSent += integer(r.bytesSent) || 0;
          if (r.kind === "video" || r.mediaType === "video")
            result.framesEncoded = integer(r.framesEncoded);
        }
      });
      if (pair) {
        const local = report.get(pair.localCandidateId),
          remote = report.get(pair.remoteCandidateId);
        result.localCandidateType = candidateType(local?.candidateType);
        result.remoteCandidateType = candidateType(remote?.candidateType);
        result.candidateProtocol = ["udp", "tcp"].includes(local?.protocol)
          ? local.protocol
          : null;
        result.currentRoundTripTimeMs = duration(
          pair.currentRoundTripTime * 1000,
        );
      }
      result.bytesSent = integer(result.bytesSent) ?? 0;
      // Local IPC diagnostics only; the supervisor forwards only `stats` to the
      // relay. Enumerations and presence flags never expose SDP or addresses.
      const known = (value, choices) => choices.includes(value) ? value : null;
      const handshake = {
        signalingState: known(a.pc.signalingState, ["stable", "have-local-offer", "have-remote-offer", "have-local-pranswer", "have-remote-pranswer", "closed"]),
        iceConnectionState: known(a.pc.iceConnectionState, ["new", "checking", "connected", "completed", "failed", "disconnected", "closed"]),
        iceGatheringState: known(a.pc.iceGatheringState, ["new", "gathering", "complete"]),
        hasLocalDescription: !!a.pc.localDescription,
        hasRemoteDescription: !!a.pc.remoteDescription,
        answerApplied: a.answer !== null,
        localDescription: descriptionShape(a.pc.localDescription),
        remoteDescription: descriptionShape(a.pc.remoteDescription),
      };
      return { rtcID: id, state: result.state, stats: result, handshake };
    };
    return {
      offer,
      answer,
      close,
      stats,
      touch,
      capable,
      active: () => !!current,
      applyProfile,
    };
  };
})();
