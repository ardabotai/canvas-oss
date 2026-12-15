import React from 'react';
import type {MediaIntent, MediaProvider, MediaSessionSnapshot} from './contracts';
import {post} from './bridge';

export function MediaView({provider,session,audioStatus}:{provider:MediaProvider;session?:MediaSessionSnapshot|null;audioStatus?:string}) {
  const current = session?.provider === provider && session.phase !== 'closed' ? session : undefined;
  const items = current?.candidates.length ? current.candidates : current?.queue ?? [];
  const send = (action:MediaIntent['action'], parameters:Partial<MediaIntent>={}) => post({type:'media.request',payload:{intent:{provider,action,...parameters},sessionID:current?.sessionID,commandRevision:current?.commandRevision}});
  const connect = () => post({type:'media.connect',payload:{provider}});
  return <aside className="video-sidebar" aria-label="Video controls">
    <div className="view-eyebrow">{provider === 'youtube' ? 'YOUTUBE' : 'YOUTUBE TV'}</div>
    <h1>{current?.currentCandidate?.title ?? 'Your screen. Your choice.'}</h1>
    <p className="video-state" role="status">{current?.message ?? (current ? current.phase : 'Connect your account in the player.')}</p>
    <button className="text-action" onClick={connect}>Account & sign in</button>
    {current && <><div className="video-buttons">
      <button onClick={()=>send('previous')} aria-label="Previous video or channel">Previous</button>
      <button onClick={()=>send(current.observedPlayback==='playing'?'pause':'resume')}>{current.observedPlayback==='playing'?'Pause':'Resume'}</button>
      <button onClick={()=>send('next')} aria-label="Next video or channel">Next</button>
      <button onClick={()=>send('mute',{enabled:!current.muted})}>{current.muted?'Unmute':'Mute'}</button>
      {provider==='youtube_tv'&&<button onClick={()=>send('go_live')}>Go live</button>}
      <button onClick={()=>send('close')}>Close video</button>
    </div><label className="video-volume">Player volume<input aria-label="Player volume" type="range" min="0" max="1" step="0.05" value={current.volume} onChange={e=>send('volume',{volume:Number(e.target.value)})}/></label></>}
    <p className="video-qualification">Embedded account playback: verification pending.</p>
    {audioStatus&&<p className="video-qualification">{audioStatus}</p>}
    {items.length>0&&<><h2>{current?.phase==='ambiguous'?'Choose a match':'Up next'}</h2><ol className="video-queue">{items.map((item,index)=><li key={item.id}><button aria-current={current?.currentCandidate?.id===item.id?'true':undefined} onClick={()=>send('select',{candidateID:item.id})}><span>{index+1}</span>{item.title}</button></li>)}</ol></>}
    <p className="video-hint">“Play Blippi” · “Watch CNN”<br/>“Stop” pauses and keeps your place.</p>
  </aside>;
}
