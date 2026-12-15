// Optional real coturn fixture. Loopback only, ephemeral secret/config, no live network.
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createIceIssuer} from '../../../DisplayRelay/ice.mjs';
export async function turnFixture(binary,state) {
  const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));
  const port=probe.address().port;await new Promise(r=>probe.close(r));
  const secret=randomBytes(32).toString('hex'),config=join(state,'turn.conf');
  writeFileSync(config,[`listening-ip=127.0.0.1`,`relay-ip=127.0.0.1`,`listening-port=${port}`,
    'realm=canvas-loopback.invalid','use-auth-secret',`static-auth-secret=${secret}`,
    'no-tls','no-dtls','no-cli','no-multicast-peers','allow-loopback-peers',
    'total-quota=8','user-quota=4','max-bps=1000000',`pidfile=${join(state,'turn.pid')}`,
    `log-file=${join(state,'turn.log')}`,'simple-log','no-stdout-log'].join('\n'),{mode:0o600});
  const child=spawn(binary,['-c',config],{stdio:'ignore'});
  let error;child.on('error',e=>error=e);
  await new Promise(r=>setTimeout(r,600));
  if(error||child.exitCode!==null||child.signalCode!==null)throw Error('isolated_turn_start_failed');
  const issuer=createIceIssuer({transportPolicy:'relay',deviceIds:['fixture'],stunUrls:[`stun:127.0.0.1:${port}`],turnUrls:[`turn:127.0.0.1:${port}?transport=udp`],secret});
  return {issue:()=>issuer('fixture'),
    async close(){
      const exited=()=>child.exitCode!==null||child.signalCode!==null;
      const wait=async ms=>{const end=Date.now()+ms;while(!exited()&&Date.now()<end)await new Promise(r=>setTimeout(r,50));};
      if(exited())return;
      child.kill('SIGTERM');await wait(2000);
      if(!exited()){child.kill('SIGKILL');await wait(2000);}
    }};
}
