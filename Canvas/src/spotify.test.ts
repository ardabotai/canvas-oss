import { describe, expect, it } from 'vitest';
import type { MediaCandidate, MediaSessionSnapshot } from './contracts';
import { activeSpotify, spotifyCandidate, spotifyCandidates, spotifyControlAvailable, spotifyStatus, spotifyTime } from './spotify';
import { applyUpdate, initialState } from './state';
import { livePolicy } from './live';
import { validateArtifact } from './artifactValidation';

const track: MediaCandidate = { provider: 'spotify', kind: 'track', id: 'track:1234567890123456789012', canonicalURL: 'https://open.spotify.com/track/1234567890123456789012', title: 'Ocean Drive', observedAt: 1789800000, pageRevision: 4, aliases: [] };
const snapshot: MediaSessionSnapshot = { provider: 'spotify', sessionID: 'spotify-session', instanceID: 'spotify-view', commandRevision: 8, pageRevision: 4, phase: 'playing', desiredPlayback: 'playing', observedPlayback: 'playing', currentCandidate: track, nowPlaying: track, candidates: [], queue: [], guide: [], volume: .5, muted: false, authState: 'signedIn', isVisible: true, availableControls: ['pause', 'next', 'volume'] };

describe('Spotify authored control boundary', () => {
  it('accepts stable Spotify identities and filters duplicates or arbitrary navigation targets', () => {
    expect(spotifyCandidate(track)).toBe(track);
    for (const item of [{ ...track, provider: 'youtube' }, { ...track, canonicalURL: 'javascript:alert(1)' }, { ...track, canonicalURL: 'https://open.spotify.com.evil.invalid/track/1234567890123456789012' }, { ...track, id: 'track:invented' }, { ...track, canonicalURL: track.canonicalURL + '?autoplay=true' }, { ...track, kind: 'playlist' }, { ...track, title: {} }, { ...track, observedAt: NaN }, { ...track, pageRevision: -1 }, null]) expect(spotifyCandidate(item)).toBeUndefined();
    expect(spotifyCandidates([track, track, {}, null])).toEqual([track]);
    expect(spotifyCandidates({})).toEqual([]);
  });
  it('offers only observed controls, with a native stop barrier while work is pending', () => {
    expect(spotifyControlAvailable(snapshot, 'pause')).toBe(true);
    expect(spotifyControlAvailable(snapshot, 'shuffle')).toBe(false);
    expect(spotifyControlAvailable({ ...snapshot, availableControls: undefined }, 'pause')).toBe(false);
    expect(spotifyControlAvailable({ ...snapshot, phase: 'requiresAuth' }, 'pause')).toBe(false);
    expect(spotifyControlAvailable({ ...snapshot, authState: 'signedOut' }, 'next')).toBe(false);
    expect(spotifyControlAvailable({ ...snapshot, phase: 'resolving', availableControls: [] }, 'stop')).toBe(true);
    expect(spotifyControlAvailable(undefined, 'stop')).toBe(false);
  });
  it('does not mistake a previous provider, closed session, or malformed authority for Spotify', () => {
    expect(activeSpotify(snapshot)).toBe(snapshot);
    expect(activeSpotify({ ...snapshot, provider: 'youtube' })).toBeUndefined();
    expect(activeSpotify({ ...snapshot, phase: 'closed' })).toBeUndefined();
    expect(activeSpotify({ ...snapshot, commandRevision: NaN })).toBeUndefined();
    expect(activeSpotify({ ...snapshot, sessionID: '' })).toBeUndefined();
  });
  it('preserves native blocking reasons and uses observed playback, never desired state', () => {
    expect(spotifyStatus({ ...snapshot, desiredPlayback: 'playing', observedPlayback: 'paused' })).toBe('Paused');
    expect(spotifyStatus({ ...snapshot, phase: 'unavailable', message: 'Protected playback unavailable in this browser.' })).toBe('Protected playback unavailable in this browser.');
    expect(spotifyStatus({ ...snapshot, authState: 'signedOut' })).toMatch('Sign in');
    expect(spotifyStatus(undefined)).toMatch('Open Spotify');
  });
  it('keeps observed time bounded and declares one-second provider refresh', () => {
    expect(spotifyTime(65.9)).toBe('1:05');
    for (const value of [undefined, Infinity, NaN, -1, '40']) expect(spotifyTime(value)).toBe('—:—');
    expect(livePolicy({ renderer: 'music' } as any)).toEqual({ mode: 'stream', intervalSeconds: 1, staleAfterSeconds: 3 });
  });
  it('rejects stale command and page observations independently from current scene/status updates', () => {
    const previous = { ...initialState, media: snapshot };
    const stale = applyUpdate(previous, { media: { ...snapshot, commandRevision: 7, observedPlayback: 'paused' }, status: 'Listening' });
    expect(stale.media).toBe(snapshot); expect(stale.status).toBe('Listening');
    expect(applyUpdate(previous, { media: { ...snapshot, pageRevision: 3 } }).media).toBe(snapshot);
    expect(applyUpdate(previous, { media: { ...snapshot, commandRevision: 9, pageRevision: 3 } }).media?.commandRevision).toBe(9);
    expect(applyUpdate(previous, { media: null }).media).toBeNull();
  });
  it('does not let a generated artifact declare media or account authority', () => {
    const artifact = { id: 'generated-one', definition: { id: 'generated', version: 1, renderer: 'generated', actions: ['media.request'], dataAdapters: [] }, source: 'export default () => <p>Music</p>', initialParams: {}, examples: [] };
    expect(() => validateArtifact(artifact as any)).toThrow('unavailable capability');
    expect(() => validateArtifact({ ...artifact, definition: { ...artifact.definition, actions: ['media.connect'] } } as any)).toThrow('unavailable capability');
  });
});
