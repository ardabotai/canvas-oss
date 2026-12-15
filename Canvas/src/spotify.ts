import type { MediaAction, MediaCandidate, MediaSessionSnapshot } from './contracts';

const kinds = new Set(['track', 'album', 'artist', 'playlist']);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Display only native-grounded Spotify identities; a title or arbitrary URL is never a playback target. */
export function spotifyCandidate(value: unknown): MediaCandidate | undefined {
  if (!value || typeof value !== 'object') return;
  const item = value as MediaCandidate;
  if (item.provider !== 'spotify' || !kinds.has(item.kind) || typeof item.id !== 'string' || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 500 || !finite(item.observedAt) || !Number.isInteger(item.pageRevision) || item.pageRevision < 0) return;
  const match = /^(track|album|artist|playlist):([A-Za-z0-9]{22})$/.exec(item.id);
  if (!match || match[1] !== item.kind || item.canonicalURL !== `https://open.spotify.com/${item.kind}/${match[2]}`) return;
  return item;
}

export function spotifyCandidates(value: unknown): MediaCandidate[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.slice(0, 100).flatMap(item => {
    const candidate = spotifyCandidate(item);
    if (!candidate || seen.has(candidate.id)) return [];
    seen.add(candidate.id);
    return [candidate];
  });
}

export function activeSpotify(session?: MediaSessionSnapshot | null): MediaSessionSnapshot | undefined {
  if (session?.provider !== 'spotify' || session.phase === 'closed' || typeof session.sessionID !== 'string' || !session.sessionID || !Number.isInteger(session.commandRevision) || session.commandRevision < 0) return;
  return session;
}

export function spotifyControlAvailable(session: MediaSessionSnapshot | undefined, action: MediaAction): boolean {
  if (!session) return false;
  // Stop is a native cancellation barrier, even while a provider search or navigation is pending.
  if (action === 'stop' || action === 'close') return true;
  if (['requiresAuth', 'unavailable', 'failed', 'closed'].includes(session.phase) || session.authState === 'signedOut') return false;
  return Array.isArray(session.availableControls) && session.availableControls.includes(action);
}

export function spotifyTime(seconds: unknown): string {
  if (!finite(seconds) || seconds < 0) return '—:—';
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function spotifyStatus(session?: MediaSessionSnapshot): string {
  if (!session) return 'Open Spotify to browse music and sign in inside Canvas.';
  if (typeof session.message === 'string' && session.message.trim()) return session.message;
  if (session.authState === 'signedOut' || session.phase === 'requiresAuth') return 'Sign in to Spotify in the player to use your library and play music.';
  if (session.phase === 'failed' || session.phase === 'unavailable') return 'Spotify playback is unavailable. Check the message in the player.';
  if (session.phase === 'resolving' || session.phase === 'searching') return 'Finding music on Spotify…';
  const labels: Record<string, string> = { playing: 'Playing', paused: 'Paused', loading: 'Waiting for Spotify playback…', ended: 'Track ended', stopped: 'Stopped', requiresAuth: 'Sign in to Spotify to play music.', unavailable: 'Spotify playback is unavailable.', failed: 'Spotify playback could not be confirmed.' };
  return labels[session.observedPlayback] ?? 'Choose music in Spotify or search below.';
}
