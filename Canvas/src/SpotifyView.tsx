import React, { useState } from 'react';
import type { MediaCandidateKind, MediaIntent, MediaSessionSnapshot } from './contracts';
import { post } from './bridge';
import { activeSpotify, spotifyCandidate, spotifyCandidates, spotifyControlAvailable, spotifyStatus, spotifyTime } from './spotify';

/** The retained native Spotify surface owns authentication, media and its one-second observations. */
export function SpotifyView({ session, audioStatus, unavailableMessage }: { session?: MediaSessionSnapshot | null; audioStatus?: string; unavailableMessage?: string }) {
  const current = activeSpotify(session);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<MediaCandidateKind | ''>('');
  const nowPlaying = spotifyCandidate(current?.nowPlaying) ?? (current?.currentCandidate?.kind === 'track' ? spotifyCandidate(current.currentCandidate) : undefined);
  const context = spotifyCandidate(current?.currentCandidate);
  const candidates = spotifyCandidates(current?.candidates);
  const items = candidates.length ? candidates : spotifyCandidates(current?.queue);
  const playing = current?.observedPlayback === 'playing';
  const volume = typeof current?.volume === 'number' && Number.isFinite(current.volume) ? Math.max(0, Math.min(1, current.volume)) : undefined;
  const position = typeof current?.currentTime === 'number' && Number.isFinite(current.currentTime) ? Math.max(0, current.currentTime) : undefined;
  const duration = typeof current?.duration === 'number' && Number.isFinite(current.duration) && current.duration > 0 ? current.duration : undefined;
  const available = (action: MediaIntent['action']) => spotifyControlAvailable(current, action);
  const send = (action: MediaIntent['action'], parameters: Partial<MediaIntent> = {}) => {
    post({ type: 'media.request', payload: { intent: { provider: 'spotify', action, ...parameters }, sessionID: current?.sessionID, commandRevision: current?.commandRevision } });
  };
  const control = (action: MediaIntent['action'], parameters: Partial<MediaIntent> = {}) => { if (available(action)) send(action, parameters); };
  const search = () => { const value = query.trim(); if (value && value.length <= 500) send('search', { query: value, ...(kind ? { kind } : {}) }); };
  const repeat = current?.repeatMode;
  const nextRepeat = repeat === 'off' ? 'context' : repeat === 'context' ? 'track' : 'off';
  return <aside className="spotify-sidebar" aria-label="Spotify controls">
    <div className="spotify-heading"><span className="spotify-note" aria-hidden="true">♫</span><span>Spotify</span><span className="spotify-live">Player sync</span></div>
    <p className="spotify-status" role="status">{!current && unavailableMessage ? unavailableMessage : spotifyStatus(current)}</p>
    <button className="text-action" onClick={() => post({ type: 'media.connect', payload: { provider: 'spotify' } })}>{current?.authState === 'signedIn' ? 'Spotify account' : 'Open Spotify & sign in'}</button>
    <div className="spotify-now-playing">
      <span className="spotify-label">{nowPlaying ? 'NOW PLAYING' : 'YOUR MUSIC'}</span>
      <h1>{nowPlaying?.title ?? context?.title ?? 'Find your next soundtrack.'}</h1>
      {context && context.id !== nowPlaying?.id && <p className="spotify-context">{context.kind} · {context.title}</p>}
      {(position !== undefined || duration !== undefined) && <div className="spotify-progress" aria-label="Track position">
        <progress aria-label="Playback progress" max={duration ?? 1} value={duration && position !== undefined ? Math.min(position, duration) : 0}/>
        <div><span>{spotifyTime(position)}</span><span>{spotifyTime(duration)}</span></div>
      </div>}
    </div>
    <div className="spotify-controls" role="group" aria-label="Spotify playback controls">
      <button aria-label="Previous track" disabled={!available('previous')} onClick={() => control('previous')}>Previous</button>
      <button className="spotify-primary" disabled={!available(playing ? 'pause' : 'resume')} onClick={() => control(playing ? 'pause' : 'resume')}>{playing ? 'Pause' : 'Resume'}</button>
      <button aria-label="Next track" disabled={!available('next')} onClick={() => control('next')}>Next</button>
      <button disabled={!available('seek')} onClick={() => control('seek', { seconds: -30 })} aria-label="Back thirty seconds">−30s</button>
      <button disabled={!available('stop')} onClick={() => control('stop')}>Stop</button>
      <button disabled={!available('seek')} onClick={() => control('seek', { seconds: 30 })} aria-label="Forward thirty seconds">+30s</button>
    </div>
    <div className="spotify-options" role="group" aria-label="Spotify audio settings">
      <button disabled={!available('shuffle') || typeof current?.shuffle !== 'boolean'} aria-pressed={current?.shuffle === true} onClick={() => control('shuffle', { enabled: !current?.shuffle })}>Shuffle{typeof current?.shuffle === 'boolean' ? current.shuffle ? ' on' : ' off' : ''}</button>
      <button disabled={!available('repeat') || !['off', 'context', 'track'].includes(repeat ?? '')} onClick={() => control('repeat', { repeatMode: nextRepeat })}>Repeat {repeat === 'track' ? 'track' : repeat === 'context' ? 'all' : repeat === 'off' ? 'off' : '—'}</button>
      <button disabled={!available('mute')} onClick={() => control('mute', { enabled: !current?.muted })}>{current?.muted ? 'Unmute' : 'Mute'}</button>
    </div>
    <div className="spotify-volume" role="group" aria-label="Spotify player volume">
      <button aria-label="Spotify volume down" disabled={!available('volume') || volume === undefined || volume === 0} onClick={() => control('volume', { volume: Math.max(0, (volume ?? 0) - .1) })}>−</button>
      <span>Player volume <strong>{volume === undefined ? '—' : `${Math.round(volume * 100)}%`}</strong></span>
      <button aria-label="Spotify volume up" disabled={!available('volume') || volume === undefined || volume === 1} onClick={() => control('volume', { volume: Math.min(1, (volume ?? 0) + .1) })}>+</button>
    </div>
    <form className="spotify-search" onSubmit={event => { event.preventDefault(); search(); }}>
      <label htmlFor="spotify-query">Find music</label>
      <div><input id="spotify-query" aria-label="Search Spotify" value={query} maxLength={500} onChange={event => setQuery(event.target.value)} placeholder="Songs, artists, playlists…" autoComplete="off"/><button type="submit" disabled={!query.trim()}>Search</button></div>
      <select aria-label="Spotify search type" value={kind} onChange={event => setKind(event.target.value as MediaCandidateKind | '')}>
        <option value="">All music</option><option value="track">Songs</option><option value="playlist">Playlists</option><option value="album">Albums</option><option value="artist">Artists</option>
      </select>
    </form>
    <div className="spotify-library"><button disabled={!current || current.authState === 'signedOut'} onClick={() => send('library', { kind: 'playlist', library: true })}>My playlists</button><button disabled={!current} onClick={() => control('close')}>Close Spotify</button></div>
    {items.length > 0 && <section className="spotify-results" aria-label="Spotify results"><h2>{current?.phase === 'ambiguous' ? 'Choose a match' : candidates.length ? 'Music to explore' : 'Your queue'}</h2><ol>{items.map((item, index) => <li key={item.id}><button disabled={!current || ['failed', 'unavailable', 'requiresAuth'].includes(current.phase) || current.authState === 'signedOut' || item.pageRevision !== current.pageRevision} aria-current={context?.id === item.id ? 'true' : undefined} onClick={() => send('select', { candidateID: item.id })}><span className="spotify-result-number">{index + 1}</span><span><strong>{item.title}</strong><small>{item.kind === 'track' ? 'Song' : item.kind}</small></span><span aria-hidden="true">▷</span></button></li>)}</ol></section>}
    <p className="spotify-hint">“Play jazz on Spotify” · “Play my workout playlist”<br/>“Next” · “Pause music” · “Volume down”</p>
    {audioStatus && <p className="spotify-hint">{audioStatus}</p>}
  </aside>;
}
