import {createHmac} from 'node:crypto';
import {readFileSync, statSync} from 'node:fs';
const invalid = () => { throw Error('invalid_ice_configuration'); };
// Operator-only configuration. No browser/device request can select a server or
// mint arbitrary credentials. Errors deliberately exclude values and paths.
export function iceUrl(value, turn) {
  if (typeof value !== 'string' || value.length > 512) return false;
  const m = /^(stun|stuns|turn|turns):([a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::([0-9]{1,5}))?(\?transport=(udp|tcp))?$/.exec(value);
  return !!m && (turn ? m[1].startsWith('turn') : m[1].startsWith('stun')) &&
    (!m[3] || (+m[3] > 0 && +m[3] <= 65535)) && (!m[4] || turn) && !(m[1] === 'turns' && m[5] === 'udp');
}
export function createIceIssuer({stunUrls=[],turnUrls=[],secret='',deviceIds=[],transportPolicy='all',ttlSeconds=3600,now=Date.now}={}) {
  if (!['all','relay'].includes(transportPolicy)||(transportPolicy==='relay'&&!turnUrls?.length)||
      !Array.isArray(deviceIds)||deviceIds.length>1000||!deviceIds.every(v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v))||
      ((stunUrls?.length||turnUrls?.length)&&!deviceIds.length)||
      ![stunUrls,turnUrls].every(v=>Array.isArray(v)&&v.length<=4) ||
      !stunUrls.every(v=>iceUrl(v,false)) || !turnUrls.every(v=>iceUrl(v,true)) ||
      !Number.isInteger(ttlSeconds) || ttlSeconds<600 || ttlSeconds>86400 ||
      typeof secret!=='string' || (turnUrls.length ? !/^[\x21-\x7e]{32,256}$/.test(secret) : secret!=='')) invalid();
  // Copy operator inputs so callers cannot mutate validation after startup.
  stunUrls=[...stunUrls];turnUrls=[...turnUrls];
  const allowed=new Set(deviceIds);
  return (deviceId) => {
    if(!allowed.has(deviceId))return {iceServers:[],expiresAt:null,iceTransportPolicy:'all'};
    const iceServers=stunUrls.map(url=>({urls:[url]}));
    let expiresAt=null;
    if(turnUrls.length){
      expiresAt=(Math.floor(now()/1000)+ttlSeconds)*1000;
      // Coturn strips the expiry prefix for user quotas. Keep the opaque suffix
      // stable across attempts/expiry times so one device cannot multiply quota.
      const quotaId=createHmac('sha256',secret).update('canvas-turn-device-v1\0'+deviceId).digest('base64url');
      const username=`${expiresAt/1000}:${quotaId}`;
      const credential=createHmac('sha1',secret).update(username).digest('base64');
      iceServers.push({urls:[...turnUrls],username,credential});
    }
    return {iceServers,expiresAt,iceTransportPolicy:transportPolicy};
  };
}
export function iceIssuerFromEnv(env=process.env) {
  try {
    const deviceIds=JSON.parse(env.NOVA_DISPLAY_ICE_DEVICE_IDS||'[]');
    const stunUrls=JSON.parse(env.NOVA_DISPLAY_STUN_URLS||'[]');
    const turnUrls=JSON.parse(env.NOVA_DISPLAY_TURN_URLS||'[]');
    let secret='';
    if(env.NOVA_DISPLAY_TURN_SECRET_FILE){
      const st=statSync(env.NOVA_DISPLAY_TURN_SECRET_FILE);
      if(!st.isFile() || st.size>257 || (st.mode&0o077)!==0) invalid();
      secret=readFileSync(env.NOVA_DISPLAY_TURN_SECRET_FILE,'utf8').trim();
    }
    return createIceIssuer({stunUrls,turnUrls,secret,deviceIds,transportPolicy:env.NOVA_DISPLAY_ICE_POLICY||'all',ttlSeconds:Number(env.NOVA_DISPLAY_TURN_TTL_SECONDS||3600)});
  } catch { invalid(); }
}
