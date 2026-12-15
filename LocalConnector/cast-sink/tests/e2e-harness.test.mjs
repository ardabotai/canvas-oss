// Fake child executables test harness orchestration only; no Chrome or LAN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const harness = fileURLToPath(new URL('./e2e-host-sink.mjs', import.meta.url));

import { normalizeAddress, addressesMatch, summarizeSoak } from './e2e-host-sink.mjs';

test('normalizeAddress preserves scoped IPv6 endpoints', () => {
  const canon = '[fe80:0000:0000:0000:0000:0000:0000:1234%14]:8009';
  assert.equal(normalizeAddress('[fe80::1234%14]:8009'), canon);
  assert.equal(normalizeAddress('[fe80::1234%14]'), canon);
  assert.equal(normalizeAddress('fe80::1234%14'), canon);
  assert.equal(normalizeAddress('fe80::1234%14:8009'), canon);
  assert.equal(normalizeAddress('[FE80:0:0:0:0:0:0:1234%14]:8009'), canon);
  assert.equal(normalizeAddress('192.168.50.10:8009'), '192.168.50.10:8009');
  assert.equal(normalizeAddress('192.168.50.10'), '192.168.50.10:8009');
  assert.ok(addressesMatch('[fe80::1234%14]', 'FE80:0:0:0:0:0:0:1234%14:8009'));
  assert.ok(addressesMatch('192.168.1.30:8009', '192.168.1.30'));
  assert.equal(addressesMatch('[fe80::bad%9]:8009', '192.168.1.30:8009'), false);
});

const fixture = `
import fs from 'node:fs';
const input=JSON.parse(fs.readFileSync(0,'utf8')),command=process.argv[2];
const root=process.env.NOVA_LOCAL_STATE_DIR,meta=root+'/sink.json',host=root+'/host',stop=root+'/stop';
const mode=process.env.FIXTURE_RESULT;
const reply=value=>console.log(JSON.stringify({ok:true,sessionID:input.sessionID,...value}));
const status=()=>{
  if(!fs.existsSync(meta))return {state:'inactive'};
  const m=JSON.parse(fs.readFileSync(meta)),frames=Math.floor((Date.now()-m.time)/10);
  return {state:m.dryRun?'dry_running':'sending',videoFrames:frames,audioFrames:frames,bytes:frames*100,receiverPlaybackProven:false};
};
if(command==='host_start'){fs.writeFileSync(host,'');reply({state:'capturing'});}
else if(command==='host_status')reply({state:fs.existsSync(host)?'capturing':'stopped',consumerConnected:false});
else if(command==='host_stop'){
  if(mode==='stop_cleanup_host_fail'){reply({ok:false,error:'host_stop_failed'});process.exitCode=1;}
  else{fs.rmSync(host,{force:true});reply({state:'stopped'});}
}
else if(command==='discover'){
  fs.writeFileSync(root+'/discovered','');
  const device={id:process.env.FIXTURE_ID||'2222222233339444b555666666666666',name:process.env.FIXTURE_NAME||'Demo Display',model:'Fixture Cast',addresses:[process.env.FIXTURE_ADDRESS||'192.168.50.11:8009']};
  const devices=[device];
  if(process.env.FIXTURE_NEIGHBOR_IPV6)devices.push({id:'deadbeefscoped',name:'Scoped Neighbor',model:'Fixture Cast',addresses:[process.env.FIXTURE_NEIGHBOR_IPV6]});
  reply({devices:mode==='not_found'?[]:mode==='ambiguous'?[device,device]:devices});
}
else if(command==='probe'){
  if(!fs.existsSync(root+'/discovered'))throw new Error('probe_before_discovery');
  if(mode==='probe_auth_failed'){reply({ok:false,error:'cast_authentication_failed'});process.exitCode=1;}
  else {fs.writeFileSync(root+'/probed','');reply({state:mode==='probe_busy'?'busy':'idle',appIds:mode==='probe_busy'?['233637DE']:['E8C28D3C']});}
}
else if(command==='status')reply(status());
else if(command==='stop'){fs.writeFileSync(stop,'');reply({state:'stopping'});}
else if(command==='start'){
  if(!input.dryRun){
    if(!fs.existsSync(root+'/probed'))throw new Error('start_before_probe');
    if(input.targetID!==(process.env.FIXTURE_ID||'2222222233339444b555666666666666')||input.address!==(process.env.NOVA_CAST_E2E_ADDRESS||process.env.FIXTURE_ADDRESS||'192.168.50.11:8009'))throw new Error('wrong_live_target');
  }
  if(input.dryRun&&(input.targetID||input.address||input.targetName))throw new Error('dry_target_forbidden');
  if(!input.dryRun&&mode!=='pass'&&!mode.startsWith('stop_')&&!mode.startsWith('crash_')){
    if(mode==='send_cleanup')reply({ok:false,state:'failed',error:'cast_control_closed',runOutcome:'failed',cleanup:{confirmed:false,error:'cast_cleanup_unconfirmed'}});
    else if(mode==='silent_cleanup')reply({state:'stopped',cleanup:{confirmed:false}});
    else if(mode==='negotiation_cleanup')reply({ok:false,state:'failed',error:'cast_negotiation_failed',cleanup:{senderShutdown:true,applicationStop:false,connectionClose:false,confirmed:false,error:'cast_cleanup_unconfirmed'}});
    else if(mode==='negotiation_missing_cleanup')reply({ok:false,state:'failed',error:'cast_negotiation_failed'});
    else if(mode==='launch_cleanup')reply({ok:false,state:'failed',error:'cast_launch_failed',cleanup:{confirmed:false,error:'cast_cleanup_unconfirmed'}});
    else if(mode==='negotiation_confirmed')reply({ok:false,state:'failed',error:'cast_negotiation_failed',cleanup:{confirmed:true}});
    else if(mode==='empty_output'){} // Abrupt exit before any foreground evidence.
    else reply({ok:false,state:'failed',error:mode,cleanup:{confirmed:true}});
    process.exitCode=mode==='silent_cleanup'?0:1;
  }else{
    fs.rmSync(stop,{force:true});fs.writeFileSync(meta,JSON.stringify({time:Date.now(),dryRun:input.dryRun}));
    reply({...status(),cleanup:{pending:true}});
    if(!input.dryRun&&mode.startsWith('crash_')){
      reply({...status(),cleanup:{confirmed:true}}); // A non-final record never authorizes deletion.
      if(mode==='crash_malformed_final')process.stdout.write('{"state":"failed"');
      process.exitCode=1;
    }else{
    const end=()=>{
      const last=status();clearInterval(timer);fs.rmSync(meta,{force:true});
      if(!input.dryRun&&mode==='stop_missing_cleanup')reply({...last,state:'stopped'});
      else if(!input.dryRun&&mode==='stop_missing_final')reply({...last,cleanup:{confirmed:true}});
      else if(!input.dryRun&&mode==='stop_silent_cleanup')reply({...last,state:'stopped',cleanup:{confirmed:false}});
      else if(!input.dryRun&&mode.startsWith('stop_')){
        const failed=mode==='stop_send_failure',error=failed?'cast_control_closed':'cast_cleanup_unconfirmed';
        reply({...last,ok:false,state:'failed',error,stopRequested:true,reachedSending:true,runOutcome:failed?'failed':'stopped',cleanup:{confirmed:false,error:'cast_cleanup_unconfirmed'}});
        reply({ok:false,error});process.exitCode=1;
      }else reply({...last,state:'stopped',cleanup:{confirmed:true}});
    };
    const timer=setInterval(()=>{if(fs.existsSync(stop))end();},20);
    process.on('SIGTERM',end);
    }
  }
}
`;

for (const scenario of [
  { name: 'dry-only never discovers or starts live', live: false, mode: 'pass', exit: 0, status: 'disabled', starts: 0 },
  { name: 'live success samples sending and stops both processes', live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1 },
  { name: 'busy exits 2 without retrying and stops the host', live: true, mode: 'cast_receiver_busy', exit: 2, status: 'busy', starts: 1 },
  { name: 'authentication failure exits 3 without retrying', live: true, mode: 'cast_authentication_failed', exit: 3, status: 'failed', starts: 1 },
  { name: 'identity mismatch never retries', live: true, mode: 'cast_identity_mismatch', exit: 3, status: 'failed', starts: 1 },
  { name: 'P1 death after sending without final retains state', live: true, mode: 'crash_sending', exit: 1, status: 'failed', starts: 1, cleanup: true, missingFinal: true },
  { name: 'P1 truncated final after sending retains state', live: true, mode: 'crash_malformed_final', exit: 1, status: 'failed', starts: 1, cleanup: true, missingFinal: true },
  { name: 'P1 zero exit after stop without final retains state', live: true, mode: 'stop_missing_final', exit: 1, status: 'failed', starts: 1, cleanup: true, missingFinal: true },
  { name: 'P1 stopped without cleanup confirmation retains state', live: true, mode: 'stop_missing_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true },
  { name: 'P1 negotiation failure with unconfirmed teardown retains state and initiating error', live: true, mode: 'negotiation_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true, error: 'cast_negotiation_failed' },
  { name: 'P1 legacy negotiation failure without cleanup retains state', live: true, mode: 'negotiation_missing_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true, error: 'cast_negotiation_failed' },
  { name: 'P1 uncertain launch retains state and initiating error', live: true, mode: 'launch_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true, error: 'cast_launch_failed' },
  { name: 'P1 no live foreground evidence retains state', live: true, mode: 'empty_output', exit: 1, status: 'failed', starts: 1, cleanup: true },
  { name: 'confirmed negotiation teardown permits deletion but preserves failure', live: true, mode: 'negotiation_confirmed', exit: 3, status: 'failed', starts: 1, error: 'cast_negotiation_failed' },
  { name: 'P2 legacy cleanup failure exits 1 and retains state', live: true, mode: 'cast_cleanup_unconfirmed', exit: 1, status: 'failed', starts: 1, cleanup: true },
  { name: 'initiating failure survives cleanup caveat with retained state', live: true, mode: 'send_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true, error: 'cast_control_closed' },
  { name: 'unconfirmed cleanup in a zero exit is never silently deleted', live: true, mode: 'silent_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true },
  { name: 'zero exit with unconfirmed cleanup after stop cannot pass', live: true, mode: 'stop_silent_cleanup', exit: 1, status: 'failed', starts: 1, cleanup: true },
  { name: 'intentional stop after thresholds passes with caveat but exits 1', live: true, mode: 'stop_cleanup', exit: 1, status: 'passed_with_cleanup_caveat', starts: 1, cleanup: true },
  { name: 'sender failure after thresholds and a stop is not a caveat pass', live: true, mode: 'stop_send_failure', exit: 1, status: 'failed', starts: 1, cleanup: true, error: 'cast_control_closed' },
  { name: 'caveat pass requires clean host_stop', live: true, mode: 'stop_cleanup_host_fail', exit: 1, status: 'failed', starts: 1, cleanup: true, hostError: 'host_stop_failed' },
  { name: 'probe busy exits without host or live start', live: true, mode: 'probe_busy', exit: 2, status: 'busy', starts: 0, early: true },
  { name: 'probe authentication failure prevents launch', live: true, mode: 'probe_auth_failed', exit: 3, status: 'failed', starts: 0, early: true },
  { name: 'missing discovery match prevents launch', live: true, mode: 'not_found', exit: 3, status: 'failed', starts: 0, early: true },
  { name: 'ambiguous discovery prevents launch', live: true, mode: 'ambiguous', exit: 3, status: 'failed', starts: 0, early: true },
  { name: 'conflicting pins fail closed', live: true, mode: 'pass', exit: 3, status: 'failed', starts: 0, early: true,
    env: { NOVA_CAST_E2E_TARGET_NAME: 'Wrong name' } },
  { name: 'explicit live target required', live: true, mode: 'pass', exit: 3, status: 'failed', starts: 0,
    preflight: 'live_target_required', env: { NOVA_CAST_E2E_TARGET_ID: '', NOVA_CAST_E2E_TARGET_NAME: '', NOVA_CAST_E2E_ADDRESS: '' } },
  { name: 'Ultra pins admitted after discovery and probe', live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1,
    env: { NOVA_CAST_E2E_TARGET_ID: '11111111-2222-F333-A444-555555555555', NOVA_CAST_E2E_TARGET_NAME: 'Demo TV', NOVA_CAST_E2E_ADDRESS: '192.168.50.10:8009',
      FIXTURE_ID: '111111112222f333a444555555555555', FIXTURE_NAME: 'Demo TV', FIXTURE_ADDRESS: '192.168.50.10:8009' } },
  ...['NAME', 'ID', 'ADDRESS'].map(selector => ({ name: `third-party receiver selected by ${selector}`, live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1,
    env: { NOVA_CAST_E2E_TARGET_ID: selector === 'ID' ? 'abcd1234' : '', NOVA_CAST_E2E_TARGET_NAME: selector === 'NAME' ? 'My TV' : '', NOVA_CAST_E2E_ADDRESS: selector === 'ADDRESS' ? '192.168.1.30:8009' : '',
      FIXTURE_ID: 'abcd1234', FIXTURE_NAME: 'My TV', FIXTURE_ADDRESS: '192.168.1.30:8009' } })),
  { name: 'scoped IPv6 ADDRESS pin selects matching receiver', live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1,
    env: { NOVA_CAST_E2E_TARGET_ID: '', NOVA_CAST_E2E_TARGET_NAME: '', NOVA_CAST_E2E_ADDRESS: '[fe80::1234%14]:8009',
      FIXTURE_ID: 'scopedreceiver01', FIXTURE_NAME: 'Scoped TV', FIXTURE_ADDRESS: '[fe80::1234%14]:8009' } },
  { name: 'expanded IPv6 ADDRESS pin matches compressed discovery', live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1,
    env: { NOVA_CAST_E2E_TARGET_ID: '', NOVA_CAST_E2E_TARGET_NAME: '', NOVA_CAST_E2E_ADDRESS: '[FE80:0:0:0:0:0:0:1234%14]:8009',
      FIXTURE_ID: 'scopedreceiver01', FIXTURE_NAME: 'Scoped TV', FIXTURE_ADDRESS: '[fe80::1234%14]:8009' } },
  { name: 'scoped IPv6 neighbor does not abort IPv4 ID selection', live: true, mode: 'pass', exit: 0, status: 'passed', starts: 1,
    env: { NOVA_CAST_E2E_TARGET_ID: 'abcd1234', NOVA_CAST_E2E_TARGET_NAME: '', NOVA_CAST_E2E_ADDRESS: '',
      FIXTURE_ID: 'abcd1234', FIXTURE_NAME: 'My TV', FIXTURE_ADDRESS: '192.168.1.30:8009',
      FIXTURE_NEIGHBOR_IPV6: '[fe80::abcd%en0]:8009' } },
]) {
  test(scenario.name, { timeout: 20000 }, async () => {
    const dir = await mkdtemp('/tmp/nova-e2e-fixture-');
    let retained;
    try {
      const bin = dir + '/fixture.mjs', result = dir + '/result.json';
      await writeFile(bin, '#!/usr/bin/env node\n' + fixture, { mode: 0o700 });
      let exitCode = 0;
      try {
        await exec(process.execPath, [harness], {
          env: { ...process.env, NOVA_CLI_BIN: bin, NOVA_CAST_SINK_BIN: bin,
            NOVA_HOST_CHROME: '/fixture/chrome', NOVA_CAST_E2E_RESULT: result,
            NOVA_CAST_E2E_TARGET_ID: '2222222233339444b555666666666666',
            NOVA_CAST_E2E_ADDRESS: '192.168.50.11:8009', NOVA_CAST_E2E_TARGET_NAME: 'Demo Display',
            NOVA_CAST_E2E_LIVE: scenario.live ? '1' : '0', FIXTURE_RESULT: scenario.mode, ...scenario.env },
          timeout: 18000, maxBuffer: 1024 * 1024,
        });
      } catch (error) { exitCode = error.code; }
      const evidence = JSON.parse(await readFile(result, 'utf8'));
      assert.equal(exitCode, scenario.exit);
      assert.equal(evidence.exitCode, scenario.exit);
      if (scenario.preflight) {
        assert.equal(evidence.live.error, scenario.preflight);
        assert.equal(evidence.dryRun.status, 'not_run');
        assert.deepEqual(evidence.commands, []);
        assert.equal(evidence.live.startAttempts, 0);
        return;
      }
      assert.equal(evidence.live.status, scenario.status);
      assert.equal(evidence.live.startAttempts, scenario.starts);
      if (scenario.early) {
        assert.equal(evidence.dryRun.status, 'not_run');
        assert.equal(evidence.commands.filter(c => ['host_start', 'start', 'stop', 'host_stop'].includes(c.command)).length, 0);
        return;
      }
      assert.equal(evidence.dryRun.status, 'passed');
      assert.equal(evidence.live.status, scenario.status);
      assert.equal(evidence.live.startAttempts, scenario.starts);
      assert.equal(evidence.commands.filter(c => c.command === 'start').length, 1 + scenario.starts);
      assert.equal(evidence.commands.filter(c => c.command === 'discover').length, scenario.live ? 1 : 0);
      assert.equal(evidence.commands.filter(c => c.command === 'probe').length, scenario.live ? 1 : 0);
      if (scenario.live) assert.deepEqual(evidence.commands.slice(0, 3).map(c => c.command), ['discover', 'probe', 'host_start']);
      const liveStarts = evidence.commands.filter(c => c.command === 'start' && !c.input.dryRun);
      assert.equal(liveStarts.length, scenario.starts);
      for (const c of liveStarts) assert.deepEqual(c.input, {
        sessionID: 'cast-e2e', targetID: scenario.env?.FIXTURE_ID || '2222222233339444b555666666666666',
        address: (scenario.env?.NOVA_CAST_E2E_ADDRESS || scenario.env?.FIXTURE_ADDRESS || '192.168.50.11:8009'),
      });
      retained = evidence.cleanup.retainedStateDirectory;
      if (scenario.hostError) assert.equal(evidence.cleanup.hostError, scenario.hostError);
      else assert.equal(evidence.cleanup.hostFinal.state, 'stopped');
      assert.equal(evidence.cleanup.error, scenario.cleanup ? 'cast_cleanup_unconfirmed' : undefined);
      if (scenario.cleanup) {
        assert.ok(retained);
        await access(retained);
      } else assert.equal(retained, undefined);
      if (scenario.error) assert.equal(evidence.live.error, scenario.error);
      if (scenario.missingFinal) {
        assert.equal(evidence.live.final, undefined);
        assert.match(liveStarts[0].stdout, /"state":"sending"/);
      }
      assert.equal(evidence.receiverPlaybackProven, false);
      if (scenario.status === 'passed') {
        assert.equal(evidence.live.frameGrowth.final.state, 'sending');
        assert.equal(evidence.live.final.state, 'stopped');
      }
      if (scenario.status === 'passed_with_cleanup_caveat') {
        assert.equal(evidence.live.frameGrowth.final.state, 'sending');
        assert.ok(evidence.live.frameGrowth.final.videoFrames > 45);
        assert.ok(evidence.live.frameGrowth.final.audioFrames > 45);
        assert.equal(evidence.live.stop.state, 'stopping');
        assert.equal(evidence.live.stopRequested, true);
        assert.equal(evidence.live.hostAfterStop.consumerConnected, false);
        assert.equal(evidence.live.cleanupCaveat, 'cast_cleanup_unconfirmed');
        assert.equal(evidence.live.final.runOutcome, 'stopped');
      }
    } finally {
      if (retained) await rm(retained, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('soak summary passes only on continuous growth in sending/reconnecting', () => {
  const at = i => new Date(Date.UTC(2026, 9, 1, 0, 0, i * 5)).toISOString();
  const sample = (i, v, a, extra = {}) => ({ at: at(i), state: 'sending', videoFrames: v, audioFrames: a, reconnects: 0, ...extra });
  const steady = [
    sample(0, 100, 250, { videoBitrate: 10_000_000, rttMs: 8 }),
    sample(1, 250, 500, { videoBitrate: 7_000_000, rttMs: 12, retransmitRatio: 0.06, keyframeRequests: 3, keyframesSent: 4 }),
    sample(2, 400, 750, { state: 'reconnecting', videoBitrate: 7_000_000, rttMs: 30, reconnects: 1 }),
    sample(3, 550, 1000, { videoBitrate: 7_700_000, rttMs: 9, reconnects: 1, keyframeRequests: 3, keyframesSent: 6 }),
  ];
  const ok = summarizeSoak(steady);
  assert.equal(ok.passed, true);
  assert.equal(ok.elapsedSeconds, 15);
  assert.equal(ok.videoFps, 30);
  assert.deepEqual(ok.bitrate, { min: 7_000_000, max: 10_000_000, last: 7_700_000 });
  assert.equal(ok.rttMs.p95, 30);
  assert.equal(ok.maxRetransmitRatio, 0.06);
  assert.equal(ok.reconnects, 1);
  const stalled = summarizeSoak([steady[0], sample(1, 100, 500)]);
  assert.equal(stalled.passed, false);
  assert.equal(stalled.stalls.length, 1);
  const failed = summarizeSoak([steady[0], sample(1, 250, 500, { state: 'failed' })]);
  assert.equal(failed.passed, false);
  assert.equal(summarizeSoak([steady[0], sample(1, 250, 500, { reconnects: 3 })]).passed, false);
  assert.equal(summarizeSoak([steady[0]]).passed, false, 'one sample proves nothing');
});
