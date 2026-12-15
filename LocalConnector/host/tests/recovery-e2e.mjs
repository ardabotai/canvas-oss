// Real owned Chrome/native worker restart with a synthetic appliance origin.
// No production profile, identity, relay, dashboard or physical display is used.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const state = mkdtempSync(join(tmpdir(), 'cr-'));
const binary = resolve(process.env.CANVAS_TEST_BINARY || 'LocalConnector/cli/target/debug/canvas');
const env = { ...process.env, NOVA_LOCAL_STATE_DIR: state };
const sessionID = 'recovery-e2e';
const fixture = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><body style="background:#123;color:white"><h1>Isolated recovery fixture</h1><script>
window.recoveryFinished = (async()=> { await window.__novaRecoveryReady; window.restored = window.__novaRecoveryWorkspace || null; })();
window.draft = null;
window.__novaStreaming = {snapshot: () => ({private:false,render:null,recovery:{status:window.restored?'restored':'current',savedAt:null,dataFreshness:'unknown'},secret:'SYNTHETIC_NOT_FOR_DIAGNOSTICS'})};
const context = new AudioContext(); const tone = context.createOscillator(); tone.connect(context.destination); tone.start();
</script>`);
});
function cli(command, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(binary, [command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const timeout = setTimeout(() => { p.kill('SIGKILL'); reject(Error(`${command} timed out`)); }, 65000);
    let out = ''; p.stdout.on('data', b => out += b);
    p.on('error', e => { clearTimeout(timeout); reject(e); });
    p.on('exit', code => {
      clearTimeout(timeout);
      try { const v = JSON.parse(out); if (code || !v.ok) reject(Error(`${command}: ${JSON.stringify(v)}`)); else resolve(v); }
      catch (e) { reject(e); }
    });
    p.stdin.end(JSON.stringify(args));
  });
}
function ipc(command) {
  return new Promise((resolve, reject) => {
    const socket = connect(join(state, 'host', sessionID, 'live.sock'));
    let out = '';
    socket.setTimeout(15000, () => socket.destroy(Error('fixture IPC timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify(command) + '\n'));
    socket.on('data', b => out += b);
    socket.on('end', () => { try { const v = JSON.parse(out); if (command.command !== 'status') assert.equal(v.ok, true, JSON.stringify(v)); resolve(v); } catch (e) { reject(e); } });
  });
}
async function script(source) { const value=(await ipc({ command: 'browser', action: 'script', script: source })).result; return value && typeof value==='object' && 'lifecycle' in value ? value.result : value; }
const approved = {version:2,revision:4,savedAt:1234,focusedID:'11111111-1111-4111-8111-111111111111',components:[{id:'11111111-1111-4111-8111-111111111111',title:'Approved',format:'html',source:'<p>approved</p>',state:{selectedDay:2},stateRevision:1,data:{},version:1}]};
let started = false;
let passed = false;
try {
  await new Promise(r => fixture.listen(0, '127.0.0.1', r));
  env.NOVA_ORIGIN = `http://127.0.0.1:${fixture.address().port}`;
  const args = { sessionID, presentationURL: `http://127.0.0.1:${fixture.address().port}/appliance`, mode: 'headless' };
  started = true;
  await cli('host_start', args);
  const health = await ipc({command:'health'});
  assert.deepEqual(health.page.viewport, {width:1920,height:1080,devicePixelRatio:1});
  assert.equal(health.page.render, null);
  assert(!JSON.stringify(health).includes('SYNTHETIC_NOT_FOR_DIAGNOSTICS'));
  await script(`await window.__novaRecoveryCommit(${JSON.stringify(approved)});window.draft={source:'unapproved'};localStorage.setItem('unapproved-draft','private draft');localStorage.setItem('login-token','synthetic-login');document.cookie='synthetic_login=private;path=/';return true;`);
  if (process.platform === 'linux') {
    // Kill only the Chrome child launched by this isolated worker. Both the
    // parent relationship and exact private profile prefix must match first.
    const before = await ipc({ command: 'status' });
    const worker = Number(readFileSync(join(state, 'host', sessionID, 'worker.lock', 'pid'), 'utf8'));
    const children = [...new Set(readdirSync(`/proc/${worker}/task`).flatMap(tid => {
      try { return readFileSync(`/proc/${worker}/task/${tid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean); } catch { return []; }
    }))];
    const prefix = `--user-data-dir=${join(tmpdir(), 'nova-host-' + worker + '-')}`;
    const owned = children.filter(pid => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split(/[\0\s]+/).some(arg => arg.startsWith(prefix)));
    assert.equal(owned.length, 1, 'exactly one synthetic owned Chrome process');
    const crashAt = performance.now();
    process.kill(Number(owned[0]), 'SIGKILL');
    const deadline = Date.now() + 30000;
    let after;
    while (Date.now() < deadline) {
      after = await ipc({ command: 'status' });
      if (after.hostGeneration !== before.hostGeneration && ['capturing', 'streaming'].includes(after.state)) break;
      await new Promise(r => setTimeout(r, 200));
    }
    assert.notEqual(after.hostGeneration, before.hostGeneration, 'worker recovers abruptly killed Chrome: ' + JSON.stringify(after));
    assert(['capturing', 'streaming'].includes(after.state));
    const captureRecoveredMs = performance.now() - crashAt;
    const restored = await script('await window.recoveryFinished; return JSON.stringify({restored:window.restored,draft:window.draft});');
    assert.deepEqual(JSON.parse(typeof restored === 'string' ? restored : restored.value ?? restored.result), {restored:approved,draft:null});
    assert.equal(await script("return localStorage.getItem('unapproved-draft') || localStorage.getItem('login-token') || document.cookie || null;"),null);
    console.log(JSON.stringify({scope:'synthetic-native-chrome-recovery',samples:1,captureRecoveredMs:Math.round(captureRecoveredMs),approvedStateVerifiedMs:Math.round(performance.now()-crashAt),physicalDevice:false}));
    console.log('PASS: immediate SIGKILL after native durable acknowledgement restores approved workspace/state with a new host generation');
  }
  await script("localStorage.setItem('unapproved-draft','private draft');localStorage.setItem('login-token','synthetic-login');document.cookie='synthetic_login=private;path=/';return true;");
  await cli('host_stop', { sessionID });
  await cli('host_start', args);
  const value = await script('await window.recoveryFinished; return JSON.stringify({restored:window.restored,draft:window.draft});');
  const parsed = JSON.parse(typeof value === 'string' ? value : value.value ?? value.result);
  assert.deepEqual(parsed, { restored: approved, draft: null });
  assert.equal(await script("return localStorage.getItem('unapproved-draft') || localStorage.getItem('login-token') || document.cookie || null;"),null);
  console.log('PASS: native restart restores approved checkpoint/state into fresh Chrome; cookies, login storage and unapproved drafts are absent');
  const next = {...approved,revision:5,components:approved.components.map(c=>({...c,state:{selectedDay:3},stateRevision:2}))};
  // Simulate a lost native acknowledgement after fsync. The next document must
  // read disk again, not reuse the source string injected when Chrome opened.
  await script(`window.__novaRecoveryAck=()=>{};window.__novaRecoveryCommit(${JSON.stringify(next)}).catch(e=>window.lostAckCode=e.code);return true;`);
  await new Promise(r=>setTimeout(r,8200));
  assert.equal(await script('return window.lostAckCode;'),'recovery_unknown_outcome');
  async function reload() {
    await script('setTimeout(()=>location.reload(),25);return true;');
    await new Promise(r=>setTimeout(r,100));
    const deadline=Date.now()+10000;
    while(Date.now()<deadline){
      try { const value=await script('await window.recoveryFinished;return JSON.stringify({status:window.__novaRecoveryCheckpointStatus,restored:window.restored});');
        const parsed=JSON.parse(typeof value==='string'?value:value.value??value.result);
        if(parsed.status!=='loading')return parsed;
      } catch {}
      await new Promise(r=>setTimeout(r,100));
    }
    throw Error('synthetic recovery reload timed out');
  }
  const reloaded=await reload();
  assert.equal(reloaded.status,'restored');assert.deepEqual(reloaded.restored,next);
  const checkpointName=readdirSync(join(state,'host',sessionID)).find(name=>name.endsWith('.approved.json'));
  assert(checkpointName);
  writeFileSync(join(state,'host',sessionID,checkpointName),'{broken');
  const corrupt=await reload();assert.equal(corrupt.status,'unavailable');
  console.log('PASS: lost-ack same-context reload reads latest durable revision; corrupt checkpoint explicitly unavailable');

  passed = true;
} finally {
  if (started) await cli('host_stop', { sessionID }).catch(() => {});
  await new Promise(r => fixture.close(r));
  if (passed) rmSync(state, { recursive: true, force: true });
  else console.error('Synthetic recovery diagnostics retained at ' + state);
}
