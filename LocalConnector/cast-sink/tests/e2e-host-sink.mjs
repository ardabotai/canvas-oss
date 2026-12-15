// Mac-local native CLI -> headless host -> admitted WebM -> Chromiacast sink.
// Default: no LAN operations. Live: exactly one start, no takeover or retries.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';

const live = process.env.NOVA_CAST_E2E_LIVE === '1' || process.argv.includes('--live');
// No household defaults: live callers must select their own receiver explicitly.
const selectors = Object.fromEntries([
  ['targetID', process.env.NOVA_CAST_E2E_TARGET_ID],
  ['targetName', process.env.NOVA_CAST_E2E_TARGET_NAME],
  ['address', process.env.NOVA_CAST_E2E_ADDRESS],
].filter(([, value]) => value !== undefined && value !== ''));
const target = {};
const normalizeID = id => id.replaceAll('-', '').toLowerCase();
const expandIPv6 = (addr) => {
  const lower = addr.toLowerCase();
  if ((lower.match(/::/g) || []).length > 1) throw failure('invalid_address');
  const sides = lower.split('::');
  let parts;
  if (sides.length === 1) parts = sides[0] === '' ? [] : sides[0].split(':');
  else {
    const left = sides[0] === '' ? [] : sides[0].split(':');
    const right = sides[1] === '' ? [] : sides[1].split(':');
    const fill = 8 - left.length - right.length;
    if (fill < 0) throw failure('invalid_address');
    parts = [...left, ...Array(fill).fill('0'), ...right];
  }
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) throw failure('invalid_address');
  return parts.map(part => part.padStart(4, '0')).join(':');
};
const canonicalizeHost = (host) => {
  const pct = host.lastIndexOf('%');
  const addr = pct >= 0 ? host.slice(0, pct) : host;
  const scope = pct >= 0 ? host.slice(pct) : ''; // preserve iface/scope spelling after %
  if (addr.includes(':')) return expandIPv6(addr) + scope;
  return addr.toLowerCase();
};
const normalizeAddress = address => {
  const raw = String(address ?? '').trim();
  if (!raw || raw.length > 256) throw failure('invalid_address');
  // Bracketed IPv6: [host%scope]:port or [host%scope]
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close < 1) throw failure('invalid_address');
    const host = raw.slice(1, close);
    const rest = raw.slice(close + 1);
    if (!host || /[\x00-\x1f\x7f\s]/.test(host)) throw failure('invalid_address');
    if (rest === '') return `[${canonicalizeHost(host)}]:8009`;
    if (!/^:\d{1,5}$/.test(rest)) throw failure('invalid_address');
    return `[${canonicalizeHost(host)}]${rest}`;
  }
  // Unbracketed scoped/link-local IPv6 (may include %iface); optional trailing :port after scope.
  if (raw.includes('%') || raw.includes('::') || (raw.match(/:/g) || []).length >= 2) {
    const scopedPort = raw.match(/^(.+%[^:\]]+):(\d{1,5})$/);
    if (scopedPort) return `[${canonicalizeHost(scopedPort[1])}]:${scopedPort[2]}`;
    if (/[\x00-\x1f\x7f\s\[\]]/.test(raw)) throw failure('invalid_address');
    return `[${canonicalizeHost(raw)}]:8009`;
  }
  // IPv4 / hostname with optional :port
  const m = raw.match(/^([^:\[\]\s]+)(?::(\d{1,5}))?$/);
  if (!m) throw failure('invalid_address');
  return `${m[1]}:${m[2] || '8009'}`;
};
const addressesMatch = (left, right) => {
  try { return normalizeAddress(left) === normalizeAddress(right); }
  catch { return false; }
};
// Live-only soak: after the frame thresholds pass, keep sending for this many
// seconds and sample sink status every SOAK_INTERVAL_MS before stopping.
const soakSeconds = Number(process.env.NOVA_CAST_E2E_SOAK_SECONDS || 0);
const SOAK_INTERVAL_MS = 5000;
const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};
// Pure summary of timed status samples. A soak passes only when both A/V
// counters grow in every interval, the sink never leaves sending/reconnecting,
// and reconnects stay within the sink's own bounded budget.
function summarizeSoak(samples, { maxReconnects = 2 } = {}) {
  const stalls = [];
  const states = new Set();
  for (let i = 1; i < samples.length; i++) {
    const [a, b] = [samples[i - 1], samples[i]];
    states.add(b.state);
    if (!(b.videoFrames > a.videoFrames && b.audioFrames > a.audioFrames)) stalls.push({ from: a.at, to: b.at });
  }
  const numbers = key => samples.map(s => s[key]).filter(Number.isFinite);
  const last = samples.at(-1) || {};
  const first = samples[0] || {};
  const bitrates = numbers('videoBitrate');
  const rtts = numbers('rttMs');
  const elapsedSeconds = samples.length > 1 ? (Date.parse(last.at) - Date.parse(first.at)) / 1000 : 0;
  const summary = {
    samples: samples.length,
    elapsedSeconds,
    videoFps: elapsedSeconds ? (last.videoFrames - first.videoFrames) / elapsedSeconds : 0,
    audioFps: elapsedSeconds ? (last.audioFrames - first.audioFrames) / elapsedSeconds : 0,
    stalls,
    states: [...states],
    reconnects: last.reconnects ?? 0,
    keyframeRequests: last.keyframeRequests ?? 0,
    keyframesSent: last.keyframesSent ?? 0,
    bitrate: { min: bitrates.length ? Math.min(...bitrates) : null, max: bitrates.length ? Math.max(...bitrates) : null, last: bitrates.at(-1) ?? null },
    rttMs: { p50: percentile(rtts, 50), p95: percentile(rtts, 95) },
    maxRetransmitRatio: Math.max(0, ...numbers('retransmitRatio')),
  };
  const badState = summary.states.some(state => !['sending', 'reconnecting'].includes(state));
  summary.passed = samples.length > 1 && !stalls.length && !badState && summary.reconnects <= maxReconnects;
  return summary;
}
export { normalizeAddress, addressesMatch, expandIPv6, summarizeSoak };
function validateLiveTarget() {
  if (!Object.keys(selectors).length) throw failure('live_target_required');
  for (const value of Object.values(selectors)) {
    if (!value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) throw failure('invalid_target');
  }
  if (selectors.address) normalizeAddress(selectors.address);
}
async function preflightLive() {
  evidence.live.discovery = await command('sink', 'discover', {});
  const matches = evidence.live.discovery.devices.filter(device =>
    (!selectors.targetID || normalizeID(device.id) === normalizeID(selectors.targetID))
    && (!selectors.targetName || device.name === selectors.targetName)
    && (!selectors.address || device.addresses.some(address => addressesMatch(address, selectors.address))));
  if (matches.length !== 1) throw failure(matches.length ? 'ambiguous_target' : 'target_not_found');
  const device = matches[0];
  target.targetID = device.id;
  target.address = selectors.address || device.addresses[0];
  if (!target.address) throw failure('target_address_missing');
  evidence.live.advertisedName = device.name;
  evidence.live.model = device.model;
  evidence.live.probe = await command('sink', 'probe', target);
  if (evidence.live.probe.state === 'busy') throw failure('cast_receiver_busy');
  if (evidence.live.probe.state !== 'idle') throw failure('cast_status_failed');
}
const host = process.env.NOVA_CLI_BIN || fileURLToPath(new URL('../../cli/target/debug/nova-cast', import.meta.url));
const sinkOverride = process.env.NOVA_CAST_SINK_BIN;
const sink = sinkOverride || host;
function sinkArgv(command) {
  return sinkOverride ? [command] : ['__sink_run', command];
}
const sessionID = 'cast-e2e';
const evidence = {
  schemaVersion: 1, startedAt: new Date().toISOString(), sessionID,
  hostCommand: host, sinkCommand: sink,
  dryRun: { status: 'not_run' },
  live: { status: live ? 'not_run' : 'disabled', selectors, target, startAttempts: 0 },
  receiverPlaybackProven: false, commands: [], cleanup: {},
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let root, env, active, hostAttempted = false, interrupted = false, phase = 'dryRun';
let liveSinkSpawned = false, liveCleanupConfirmed = false;
const interrupt = () => { interrupted = true; };
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

function failure(code) { return Object.assign(new Error(code), { code }); }
function checkInterrupt() { if (interrupted) throw failure('e2e_interrupted'); }
function launch(kind, command, input) {
  const record = { kind, command, input, startedAt: new Date().toISOString(), stdout: '', stderr: '' };
  evidence.commands.push(record);
  const argv = kind === 'host' ? [command] : sinkArgv(command);
  const child = spawn(kind === 'host' ? host : sink, argv, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.on('data', b => { record.stdout += b; });
  child.stderr.on('data', b => { record.stderr += b; });
  child.stdin.on('error', () => {});
  const closed = new Promise(resolve => {
    child.on('error', error => { record.spawnError = error.code; });
    child.on('close', (code, signal) => {
      record.exitCode = code;
      record.signal = signal;
      record.finishedAt = new Date().toISOString();
      resolve(record);
    });
  });
  child.stdin.end(JSON.stringify(input));
  return { child, record, closed };
}
async function wait(p, ms) {
  let timer;
  try {
    return await Promise.race([
      p.closed,
      new Promise((_, reject) => { timer = setTimeout(() => reject(failure(`${p.record.command}_timeout`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
function records(p) {
  return p.record.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function recordSinkOutcome(p, result) {
  const replies = records(p);
  const lastState = replies.findLast(reply => reply.state !== undefined);
  const final = ['stopped', 'failed'].includes(lastState?.state) ? lastState : undefined;
  if (result) result.final = final;
  const unconfirmed = replies.some(reply => reply.error === 'cast_cleanup_unconfirmed'
      || reply.cleanup?.confirmed === false || reply.cleanup?.error === 'cast_cleanup_unconfirmed');
  const isLive = p.record.input.dryRun !== true;
  if (isLive) liveCleanupConfirmed = final?.cleanup?.confirmed === true && !unconfirmed;
  if (unconfirmed || (isLive && !liveCleanupConfirmed)) {
    evidence.cleanup.error = 'cast_cleanup_unconfirmed';
    process.exitCode = 1;
  }
  return final;
}
function assertExit(p) {
  const replies = records(p);
  const failed = replies.findLast(reply => reply.ok === false);
  if (failed || p.record.exitCode !== 0) throw failure(failed?.error || p.record.spawnError || 'child_failed');
  assert.equal(p.record.stderr, '', `${p.record.command} stderr`);
  return replies;
}
async function command(kind, name, input = { sessionID }) {
  const p = launch(kind, name, input);
  try { await wait(p, name === 'host_start' ? 40000 : 20000); }
  catch (error) { p.child.kill('SIGTERM'); await wait(p, 5000); throw error; }
  return assertExit(p).at(-1);
}
async function releasedHost() {
  const deadline = Date.now() + 7000;
  do {
    const status = await command('host', 'host_status');
    assert.ok(['capturing', 'streaming'].includes(status.state), 'host must survive sink exit');
    if (status.state === 'capturing' && status.consumerConnected === false) return status;
    await delay(100);
  } while (Date.now() < deadline);
  throw failure('host_consumer_not_released');
}
async function runSink(dryRun) {
  const result = evidence[dryRun ? 'dryRun' : 'live'];
  result.status = 'running';
  result.samples = [];
  if (!dryRun) {
    assert.equal(evidence.live.startAttempts, 0, 'live start may never retry');
    evidence.live.startAttempts++;
    liveSinkSpawned = true;
  }
  active = launch('sink', 'start', { sessionID, ...(dryRun ? { dryRun: true } : target) });
  const expected = dryRun ? 'dry_running' : 'sending';
  const deadline = Date.now() + (dryRun ? 20000 : 90000);
  let baseline;
  while (Date.now() < deadline) {
    checkInterrupt();
    if (active.record.exitCode !== undefined) {
      recordSinkOutcome(active, result);
      assertExit(active);
      throw failure('sink_exited_before_stop');
    }
    const status = await command('sink', 'status');
    result.samples.push({ at: new Date().toISOString(), ...status });
    if (status.state === 'failed') throw failure(status.error || 'sink_failed');
    if (status.state === expected && status.videoFrames > 5 && status.audioFrames > 5) {
      baseline ||= { time: Date.now(), videoFrames: status.videoFrames, audioFrames: status.audioFrames, bytes: status.bytes };
      if (Date.now() - baseline.time >= 1000 && status.videoFrames > 45 && status.audioFrames > 45
          && status.videoFrames > baseline.videoFrames + 15 && status.audioFrames > baseline.audioFrames + 15
          && status.bytes > baseline.bytes) {
        assert.equal(status.receiverPlaybackProven, false);
        result.frameGrowth = { baseline, final: status };
        if (!dryRun && soakSeconds > 0) {
          const soakSamples = [{ at: new Date().toISOString(), ...status }];
          const soakEnd = Date.now() + soakSeconds * 1000;
          while (Date.now() < soakEnd) {
            checkInterrupt();
            await delay(SOAK_INTERVAL_MS);
            if (active.record.exitCode !== undefined) break;
            soakSamples.push({ at: new Date().toISOString(), ...await command('sink', 'status') });
          }
          result.soak = summarizeSoak(soakSamples);
          // Evidence keeps the summary, not every 5 s sample of a 30 min run.
          result.soak.lastSample = soakSamples.at(-1);
          if (active.record.exitCode !== undefined) {
            recordSinkOutcome(active, result);
            throw failure('sink_exited_during_soak');
          }
          if (!result.soak.passed) {
            result.stop = await command('sink', 'stop');
            await wait(active, 40000);
            recordSinkOutcome(active, result);
            active = undefined;
            throw failure('soak_failed');
          }
          console.error(`LIVE SOAK PASS: ${soakSeconds}s, ${result.soak.reconnects} reconnects, bitrate ${result.soak.bitrate.min}-${result.soak.bitrate.max}.`);
        }
        result.stop = await command('sink', 'stop');
        assert.equal(result.stop.state, 'stopping');
        result.stopRequested = true;
        await wait(active, 40000);
        const final = recordSinkOutcome(active, result);
        const cleanupCaveat = !dryRun && evidence.cleanup.error === 'cast_cleanup_unconfirmed'
          && final?.error === 'cast_cleanup_unconfirmed' && final.runOutcome === 'stopped'
          && final.stopRequested === true && final.reachedSending === true
          && final.videoFrames > 45 && final.audioFrames > 45
          && active.record.exitCode === 1 && active.record.stderr === '';
        if (!cleanupCaveat) {
          assertExit(active);
          if (evidence.cleanup.error) throw failure(evidence.cleanup.error);
          assert.equal(final.state, 'stopped');
        }
        active = undefined;
        result.hostAfterStop = await releasedHost();
        result.status = cleanupCaveat ? 'awaiting_cleanup_caveat_checks' : 'passed';
        if (cleanupCaveat) result.cleanupCaveat = 'cast_cleanup_unconfirmed';
        else console.error(`${dryRun ? 'DRY RUN' : 'LIVE'} PASS: rising A/V frames, sink stopped, host survives.`);
        return;
      }
    }
    await delay(200);
  }
  throw failure('av_frame_growth_timeout');
}

async function main() {
const server = http.createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><style>body{margin:0;background:black}canvas{width:100vw;height:100vh;object-fit:contain}</style>
<canvas width="1920" height="1080"></canvas><script>
const c=document.querySelector('canvas'),x=c.getContext('2d');
function draw(t){x.fillStyle='#102030';x.fillRect(0,0,1920,1080);x.fillStyle='#20e0c0';x.fillRect(t/3%1720,400,200,200);x.fillStyle='white';x.font='60px sans-serif';x.fillText('Nova host → sink e2e  '+(t/1000).toFixed(1)+' s',120,180);requestAnimationFrame(draw)}requestAnimationFrame(draw);
const a=new AudioContext({sampleRate:48000}),o=a.createOscillator(),g=a.createGain();o.frequency.value=880;g.gain.value=.05;o.connect(g).connect(a.destination);o.start();a.resume();</script>`);
});

try {
  if (live) {
    phase = 'live';
    validateLiveTarget(); // Fail before spawning anything or making LAN requests.
    phase = 'dryRun';
  }
  assert.ok(process.env.NOVA_HOST_CHROME, 'Set NOVA_HOST_CHROME to Chrome for Testing');
  root = await mkdtemp('/tmp/nova-cast-e2e-');
  env = { ...process.env, NOVA_LOCAL_STATE_DIR: root };
  delete env.NOVA_HOST_HELPER;
  if (process.env.NOVA_HOST_HELPER) env.NOVA_HOST_HELPER = process.env.NOVA_HOST_HELPER;
  if (live) {
    phase = 'live';
    await preflightLive(); // Discover and read-only busy check before even starting Chrome.
    checkInterrupt();
    phase = 'dryRun';
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  hostAttempted = true;
  evidence.hostStart = await command('host', 'host_start', {
    sessionID, presentationURL: `http://127.0.0.1:${server.address().port}/`, mode: 'headless',
  });
  assert.ok(['capturing', 'streaming'].includes(evidence.hostStart.state));
  await runSink(true);
  if (live) {
    phase = 'live';
    checkInterrupt();
    console.error('LIVE: discovered and probed idle receiver; one start, native busy recheck, no retries.');
    await runSink(false);
  }
} catch (error) {
  const code = error.code || error.message;
  evidence[phase].status = code === 'cast_receiver_busy' ? 'busy' : 'failed';
  evidence[phase].error = code;
  if (code === 'cast_cleanup_unconfirmed') evidence.cleanup.error = code;
  process.exitCode = evidence.cleanup.error ? 1 : code === 'cast_receiver_busy' ? 2 : phase === 'live' ? 3 : 1;
  console.error(`${phase.toUpperCase()} ${code}. No retry or receiver relaunch.`);
} finally {
  // Only address our private session. SIGTERM lets the sink finish owned-session
  // cleanup; never SIGKILL it during launch/negotiation or stop another app.
  if (active) {
    try {
      if (active.record.exitCode === undefined) {
        try { evidence.cleanup.sinkStop = await command('sink', 'stop'); }
        catch (error) {
          evidence.cleanup.sinkStopError = error.code || error.message;
          active.child.kill('SIGTERM');
        }
        try { await wait(active, 40000); }
        catch { active.child.kill('SIGTERM'); await wait(active, 40000); }
      }
      evidence.cleanup.sinkExit = { ...active.record };
      recordSinkOutcome(active, evidence[phase]);
      evidence.cleanup.hostAfterSink = await releasedHost();
    } catch (error) {
      evidence.cleanup.error = error.code || error.message;
      process.exitCode = 1;
    }
  }
  if (hostAttempted) {
    try {
      evidence.cleanup.hostStop = await command('host', 'host_stop');
      assert.equal(evidence.cleanup.hostStop.state, 'stopped');
      evidence.cleanup.hostFinal = await command('host', 'host_status');
      assert.equal(evidence.cleanup.hostFinal.state, 'stopped');
    } catch (error) {
      evidence.cleanup.hostError = error.code || error.message;
      process.exitCode = 1;
    }
  }
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  // Host shutdown cannot prove receiver teardown. Require the live child's
  // explicit final confirmation even after a crash, malformed output or timeout.
  if (liveSinkSpawned && !liveCleanupConfirmed) {
    evidence.cleanup.error = 'cast_cleanup_unconfirmed';
    process.exitCode = 1;
  }
  if (root && !evidence.cleanup.error && !evidence.cleanup.hostError) await rm(root, { recursive: true, force: true });
  else if (root) evidence.cleanup.retainedStateDirectory = root;
  if (evidence.live.status === 'awaiting_cleanup_caveat_checks') {
    if (evidence.cleanup.error === 'cast_cleanup_unconfirmed' && !evidence.cleanup.hostError
        && evidence.cleanup.hostFinal?.state === 'stopped' && evidence.cleanup.retainedStateDirectory) {
      evidence.live.status = 'passed_with_cleanup_caveat';
      console.error('LIVE PASS with cleanup caveat: A/V thresholds met, stop requested, host released/stopped; receiver teardown unconfirmed, state retained, exit 1.');
    } else {
      evidence.live.status = 'failed';
      evidence.live.error = evidence.cleanup.hostError || evidence.cleanup.error || 'cleanup_caveat_checks_failed';
      process.exitCode = 1;
    }
  }
  evidence.finishedAt = new Date().toISOString();
  evidence.exitCode = process.exitCode || 0;
  const json = JSON.stringify(evidence, null, 2) + '\n';
  if (process.env.NOVA_CAST_E2E_RESULT) await writeFile(process.env.NOVA_CAST_E2E_RESULT, json, { mode: 0o600 });
  console.log(json);
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
