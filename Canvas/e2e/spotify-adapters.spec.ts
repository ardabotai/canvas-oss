import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Production fixed scripts against offline fixtures: no account or DRM claims.
const swift = readFileSync(new URL('../../Sources/LensNextApp/SpotifyDOMScripts.swift', import.meta.url), 'utf8');
const scripts = Object.fromEntries([...swift.matchAll(/static let (\w+) = #"""([\s\S]*?)"""#/g)].map(m => [m[1], m[2]]));
const track = '0123456789abcdefghijkl', playlist = 'abcdefghijkl0123456789';
async function fixture(page: Page, html: string, path = '/search/focus', origin = 'https://open.spotify.com') {
  const searchQuery = path.startsWith('/search/') ? decodeURIComponent(path.slice('/search/'.length).replace(/^results\//, '')) : '';
  if (searchQuery && searchQuery !== 'recent' && !/<input\b/i.test(html)) html = `<input type="search" aria-label="Search" value="${searchQuery}">` + html;
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: /<(?:main|aside|nav)\b/i.test(html) ? html : `<main>${html}</main>` }));
  await page.goto(origin + path);
}
async function run(page: Page, name: string, args: Record<string, unknown> = {}) {
  return page.evaluate(async ({ source, args }) => {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    return new AsyncFunction(...Object.keys(args), source)(...Object.values(args));
  }, { source: `${scripts.guardOrigin}\n${scripts[name]}`, args });
}
async function audio(page: Page, playing = false) {
  await page.evaluate(playing => {
    const element = document.querySelector('audio')!;
    Object.defineProperties(element, { paused: { value: !playing, writable: true }, readyState: { value: 3 }, duration: { value: 180 }, currentTime: { value: 45, writable: true }, seekable: { value: { length: 1, start: () => 10, end: () => 170 } } });
    element.pause = () => Object.defineProperty(element, 'paused', { value: true, writable: true });
  }, playing);
}

test('Spotify resolves visible canonical identities and filters requested content kind without playback', async ({ page }) => {
  await fixture(page, `<a href="/track/${track}?si=tracking">A song</a><a href="/track/${track}">Duplicate</a>
    <a href="/intl-en/playlist/${playlist}">Focus</a><a href="https://evil.example/track/${track}">External</a>
    <a href="https://user:pass@open.spotify.com/track/${track}">Credential URL</a><a href="/track/short">Bad</a>
    <a style="display:none" href="/artist/${track}">Hidden</a><button onclick="window.played=true">Play</button>`);
  const result = await run(page, 'resolve', { query: 'focus', kind: 'any', library: false });
  expect(result.candidates).toEqual([
    { id: `track:${track}`, title: 'A song', kind: 'track', canonicalURL: `https://open.spotify.com/track/${track}` },
    { id: `playlist:${playlist}`, title: 'Focus', kind: 'playlist', canonicalURL: `https://open.spotify.com/playlist/${playlist}` },
  ]);
  expect((await run(page, 'resolve', { kind: 'playlist' })).candidates).toHaveLength(1);
  expect(await page.evaluate(() => (window as any).played)).toBeUndefined();
});

test('personal playlists are grounded only in library and matched by name', async ({ page }) => {
  const markup = `<button aria-label="Open user menu">Account</button><a href="/playlist/${playlist}">Evening Focus</a><a href="/playlist/${track}">Morning</a>`;
  await fixture(page, markup);
  expect(await run(page, 'resolve', { query: 'evening', kind: 'playlist', library: true })).toMatchObject({ candidates: [], category: 'library_not_observed' });
  await fixture(page, markup, '/collection/playlists');
  const matched = await run(page, 'resolve', { query: 'evening', kind: 'playlist', library: true });
  expect(matched.candidates.map((x: any) => x.title)).toEqual(['Evening Focus']);
  expect(matched.authState).toBe('signedIn');
  await fixture(page, '<button>Log in</button>', '/collection/playlists');
  expect(await run(page, 'resolve', { query: '', kind: 'playlist', library: true })).toMatchObject({ requiresAuth: true, candidates: [] });
});

test('search candidates exclude the side library, navigation, player, and unrelated outside links', async ({ page }) => {
  await fixture(page, `<aside><a href="/playlist/${playlist}">Private sidebar</a></aside><a href="/artist/${playlist}">Outside main</a><main><nav><a href="/album/${playlist}">Navigation shortcut</a></nav><a href="/track/${track}">Search result</a><footer><a href="/track/${playlist}">Current track</a></footer></main>`);
  expect((await run(page, 'resolve')).candidates.map((x: any) => x.title)).toEqual(['Search result']);
});

test('a library URL alone is not proof of a signed-in account', async ({ page }) => {
  await fixture(page, `<a href="/playlist/${playlist}">Focus</a>`, '/collection/playlists');
  expect(await run(page, 'resolve', { library: true, kind: 'playlist' })).toMatchObject({ authState: 'unknown' });
});

test('authentication origins and paths are rejected before DOM inspection', async ({ page }) => {
  for (const [origin, path] of [['https://accounts.spotify.com', '/en/login'], ['https://open.spotify.com', '/login'], ['https://evil.example', '/']]) {
    await fixture(page, '<input type="password" value="private">', path, origin);
    await page.evaluate(() => { document.querySelectorAll = () => { throw new Error('AUTH_DOM_INSPECTED'); }; });
    await expect(run(page, 'observe')).rejects.toThrow('PROVIDER_ORIGIN_REQUIRED');
  }
});

test('an in-page login form blocks inspection, controls, and search without reading values', async ({ page }) => {
  await fixture(page, '<input type="password"><button aria-label="Play" onclick="window.played=true">Play</button>');
  await page.evaluate(() => Object.defineProperty(document.querySelector('input'), 'value', { get: () => { throw new Error('CREDENTIAL_READ'); } }));
  for (const [name, args] of [['observe', {}], ['resolve', {}], ['control', { action: 'resume' }], ['search', { query: 'private' }]] as const) {
    await expect(run(page, name, args)).rejects.toThrow('AUTHENTICATION_REQUIRED');
  }
});

test('email-only login dialogs are also excluded from media inspection', async ({ page }) => {
  await fixture(page, '<div role="dialog"><input type="email" autocomplete="email"></div>');
  await expect(run(page, 'observe')).rejects.toThrow('AUTHENTICATION_REQUIRED');
});

test('browse uses the visible provider navigation once and preserves the existing audio element', async ({ page }) => {
  await fixture(page, `<nav><a href="/search" onclick="event.preventDefault();history.pushState({},'',this.href);window.searchClicks=(window.searchClicks||0)+1">Search</a><a href="/collection/playlists" onclick="event.preventDefault();history.pushState({},'',this.href);window.libraryClicks=(window.libraryClicks||0)+1">Library</a></nav><audio></audio>`, `/track/${track}`);
  await audio(page, true);
  await page.evaluate(() => { (window as any).retainedAudio = document.querySelector('audio'); });
  expect(await run(page, 'browse', { library: false })).toEqual({ opened: true, ready: true });
  expect(await run(page, 'browse', { library: false })).toEqual({ opened: true, ready: true });
  expect(await page.evaluate(() => (window as any).searchClicks)).toBe(1);
  expect(await run(page, 'browse', { library: true })).toEqual({ opened: true, ready: true });
  expect(await run(page, 'browse', { library: true })).toEqual({ opened: true, ready: true });
  expect(await page.evaluate(() => (window as any).libraryClicks)).toBe(1);
  expect(await page.evaluate(() => (window as any).retainedAudio === document.querySelector('audio'))).toBe(true);
  expect((await run(page, 'observe')).state).toBe('playing');
});

test('browse rejects hidden, outside-navigation, credential-bearing and other-origin links', async ({ page }) => {
  await fixture(page, `<a href="/search" onclick="window.bad=true">Outside navigation</a><nav>
    <a style="display:none" href="/search" onclick="window.bad=true">Hidden search</a>
    <a href="https://evil.example/search" onclick="window.bad=true">Other origin</a>
    <a href="https://open.spotify.com:444/search" onclick="window.bad=true">Other port</a>
    <a href="https://user:secret@open.spotify.com/search" onclick="window.bad=true">Credential URL</a>
    <a href="/search/results/unrelated" onclick="window.bad=true">Existing query</a>
    <a href="/collection/tracks" onclick="window.bad=true">Not the playlist library</a></nav>`, `/track/${track}`);
  expect(await run(page, 'browse', { library: false })).toEqual({ opened: false, ready: false });
  expect(await run(page, 'browse', { library: true })).toEqual({ opened: false, ready: false });
  expect(await page.evaluate(() => (window as any).bad)).toBeUndefined();
});

test('browse distinguishes dispatched navigation from the page becoming ready', async ({ page }) => {
  await fixture(page, '<nav><a href="/search" onclick="event.preventDefault();window.clicks=(window.clicks||0)+1">Search</a></nav>', `/track/${track}`);
  expect(await run(page, 'browse', { library: false })).toEqual({ opened: true, ready: false });
  expect(await page.evaluate(() => (window as any).clicks)).toBe(1);
});

test('mobile search uses the observed text input and keeps query literal', async ({ page }) => {
  await fixture(page, '<input type="text" placeholder="What do you want to listen to?" data-testid="search-input">', '/search/recent');
  const query = 'Daft Punk "; window.injected=true; //';
  expect(await run(page, 'search', { query })).toMatchObject({ opened: true, submitted: true, queryChanged: true });
  expect(await page.locator('input').inputValue()).toBe(query);
  expect(await page.evaluate(() => (window as any).injected)).toBeUndefined();
});

test('new queries reject lingering old results even after the URL and input change', async ({ page }) => {
  await fixture(page, `<main><a href="/track/${track}">Old result</a></main>`, '/search/old');
  const submitted = await run(page, 'search', { query: 'new' });
  expect(submitted.queryChanged).toBe(true);
  await page.evaluate(() => history.pushState({}, '', '/search/results/new'));
  expect(await run(page, 'resolve', { query: 'new', requireChange: true, previousFingerprint: submitted.previousFingerprint })).toMatchObject({ candidates: [], category: 'search_pending' });
  await page.locator('main a').evaluate((el, id) => { el.setAttribute('href', '/track/' + id); el.textContent = 'New result'; }, playlist);
  expect((await run(page, 'resolve', { query: 'new', requireChange: true, previousFingerprint: submitted.previousFingerprint })).candidates.map((x: any) => x.title)).toEqual(['New result']);
});

test('search resolution requires exact normalized query and settled result state', async ({ page }) => {
  await fixture(page, `<main><a href="/track/${track}">Result</a></main>`, '/search/Daft%20Punk');
  expect((await run(page, 'resolve', { query: '  DAFT   PUNK  ' })).candidates).toHaveLength(1);
  expect(await run(page, 'resolve', { query: 'other' })).toMatchObject({ candidates: [], category: 'search_pending' });
  await page.locator('main').evaluate(el => el.setAttribute('aria-busy', 'true'));
  expect(await run(page, 'resolve', { query: 'Daft Punk' })).toMatchObject({ candidates: [], category: 'search_pending' });
  await page.locator('main').evaluate(el => el.removeAttribute('aria-busy'));
  const submitted = await run(page, 'search', { query: 'Daft Punk' });
  expect(submitted.queryChanged).toBe(false);
  expect((await run(page, 'resolve', { query: 'Daft Punk', requireChange: submitted.queryChanged, previousFingerprint: submitted.previousFingerprint })).candidates).toHaveLength(1);
});

test('changed page structure and unsupported controls produce honest unavailable outcomes', async ({ page }) => {
  await fixture(page, '<main><h1>New provider layout</h1></main>', '/new-provider-page');
  expect((await run(page, 'resolve')).candidates).toEqual([]);
  expect(await run(page, 'search', { query: 'focus' })).toEqual({ opened: false, submitted: false });
  expect(await run(page, 'control', { action: 'next' })).toEqual({ ok: false, category: 'unsupported_control' });
  expect(await run(page, 'observe')).toMatchObject({ state: 'unknown', item: null, availableControls: [], nativePlayerNeeded: true });
});

test('a Pause-labelled button alone never proves playback', async ({ page }) => {
  await fixture(page, `<footer><a href="/track/${track}">Actual track</a><button data-testid="control-button-playpause" aria-label="Pause">Pause</button></footer>`);
  expect(await run(page, 'observe')).toMatchObject({ state: 'unknown', nativePlayerNeeded: true, item: { id: `track:${track}` } });
});

test('HTML audio provides observed playback while browsing context remains separate', async ({ page }) => {
  await fixture(page, `<main><h1>Evening Focus</h1></main><footer><a href="/track/${track}">Actual track</a></footer><audio></audio>`, `/playlist/${playlist}`);
  await audio(page, true);
  expect(await run(page, 'observe')).toMatchObject({ state: 'playing', currentTime: 45, duration: 180, item: { id: `track:${track}` }, nativePlayerNeeded: false });
  expect(await run(page, 'currentSelection')).toMatchObject({ candidate: { id: `playlist:${playlist}`, title: 'Evening Focus' }, item: { id: `track:${track}` }, state: 'playing' });
});

test('playback context requires an explicit now-playing context link, not artist metadata or browsed content', async ({ page }) => {
  await fixture(page, `<main><h1>Browsed playlist</h1><a aria-label="Playing from playlist Browsed" href="/playlist/${playlist}">Browsed</a></main>
    <aside><a data-testid="now-playing-context-link" href="/album/${playlist}">Unrelated sidebar</a></aside>
    <footer data-testid="now-playing-widget"><a href="/track/${track}">Track</a><a href="/artist/${playlist}">Artist metadata</a><a href="/album/${playlist}">Album metadata</a></footer>`, `/playlist/${playlist}`);
  expect((await run(page, 'observe')).contextID).toBeNull();
  await page.locator('footer').evaluate((el, id) => el.insertAdjacentHTML('beforeend', `<a aria-label="Playing from playlist Focus" href="/playlist/${id}">Focus</a>`), playlist);
  expect((await run(page, 'observe')).contextID).toBe(`playlist:${playlist}`);
  expect((await run(page, 'currentSelection')).contextID).toBe(`playlist:${playlist}`);
});

test('playing a new playlist cannot resume the unrelated global transport', async ({ page }) => {
  await fixture(page, `<main><h1>Focus</h1></main><footer><a href="/track/${track}">Old track</a><button data-testid="control-button-playpause" aria-label="Play" onclick="window.played=true">Play</button></footer>`, `/playlist/${playlist}`);
  expect(await run(page, 'control', { action: 'play' })).toEqual({ ok: false, category: 'play_target_not_observed' });
  expect(await page.evaluate(() => (window as any).played)).toBeUndefined();
  await page.locator('main').evaluate(el => el.insertAdjacentHTML('beforeend', '<button aria-label="Play Focus" onclick="window.started=true">Play Focus</button>'));
  expect(await run(page, 'control', { action: 'play' })).toMatchObject({ ok: true, dispatched: true });
  expect(await page.evaluate(() => (window as any).started)).toBe(true);
});

test('pause and resume are desired states, never blind toggles', async ({ page }) => {
  await fixture(page, '<button data-testid="control-button-playpause" aria-label="Play" onclick="window.clicks=(window.clicks||0)+1;this.setAttribute(\'aria-label\',\'Pause\')">Play</button>');
  expect(await run(page, 'control', { action: 'pause' })).toMatchObject({ ok: true, dispatched: false });
  await run(page, 'control', { action: 'resume' });
  await run(page, 'control', { action: 'resume' });
  expect(await page.evaluate(() => (window as any).clicks)).toBe(1);
});

test('resume uses paused media when native pause left a stale Pause label', async ({ page }) => {
  await fixture(page, '<button data-testid="control-button-playpause" aria-label="Pause" onclick="window.clicked=true">Pause</button><audio></audio>');
  await audio(page, false);
  await page.evaluate(() => { document.querySelector('audio')!.play = async function () { Object.defineProperty(this, 'paused', { value: false, writable: true }); (window as any).resumed = true; }; });
  expect(await run(page, 'control', { action: 'resume' })).toEqual({ ok: true });
  expect(await page.evaluate(() => (window as any).resumed)).toBe(true);
  expect(await page.evaluate(() => (window as any).clicked)).toBeUndefined();
  expect((await run(page, 'observe')).state).toBe('playing');
});

test('transport lookup prefers the exact provider test ID over an earlier content Play label', async ({ page }) => {
  await fixture(page, '<main><button aria-label="Play" onclick="window.contentClicked=true">Content Play</button></main><footer><button data-testid="control-button-playpause" aria-label="Play" onclick="window.transportClicked=true">Transport</button></footer>', '/search');
  expect(await run(page, 'control', { action: 'resume' })).toMatchObject({ ok: true, dispatched: true });
  expect(await page.evaluate(() => (window as any).transportClicked)).toBe(true);
  expect(await page.evaluate(() => (window as any).contentClicked)).toBeUndefined();
});

test('label-only transport fallback is confined to the current player', async ({ page }) => {
  await fixture(page, '<main><button aria-label="Play" onclick="window.contentClicked=true">Content Play</button></main>', '/search');
  expect(await run(page, 'control', { action: 'resume' })).toMatchObject({ ok: false, category: 'player_not_observed' });
  expect(await page.evaluate(() => (window as any).contentClicked)).toBeUndefined();
  await page.locator('body').evaluate(el => el.insertAdjacentHTML('beforeend', '<footer><button aria-label="Play" onclick="window.transportClicked=true">Transport Play</button></footer>'));
  expect(await run(page, 'control', { action: 'resume' })).toMatchObject({ ok: true });
  expect(await page.evaluate(() => (window as any).transportClicked)).toBe(true);
});

test('resume awaits the paused retained media instead of clicking any content or transport button', async ({ page }) => {
  await fixture(page, '<main><button aria-label="Play" onclick="window.contentClicked=true">Content Play</button></main><footer><button data-testid="control-button-playpause" aria-label="Play" onclick="window.transportClicked=true">Transport</button></footer><audio></audio>', '/search');
  await audio(page, false);
  await page.evaluate(() => { document.querySelector('audio')!.play = async function () { await new Promise(resolve => setTimeout(resolve, 20)); Object.defineProperty(this, 'paused', { value: false, writable: true }); (window as any).resumed = true; }; });
  expect(await run(page, 'control', { action: 'resume' })).toEqual({ ok: true });
  expect(await page.evaluate(() => ({ content: (window as any).contentClicked, transport: (window as any).transportClicked, resumed: (window as any).resumed }))).toEqual({ content: undefined, transport: undefined, resumed: true });
});

test('next and previous each dispatch once and disabled controls are unavailable', async ({ page }) => {
  await fixture(page, `<button data-testid="control-button-skip-forward" aria-label="Next" onclick="window.next=(window.next||0)+1">Next</button><button aria-label="Previous" disabled>Previous</button>`);
  expect(await run(page, 'control', { action: 'next' })).toMatchObject({ ok: true, dispatched: true });
  expect(await page.evaluate(() => (window as any).next)).toBe(1);
  expect(await run(page, 'control', { action: 'previous' })).toMatchObject({ ok: false });
});

test('seek and audio settings are bounded to real player state', async ({ page }) => {
  await fixture(page, '<audio></audio>'); await audio(page);
  expect(await run(page, 'control', { action: 'seek', seconds: 999 })).toEqual({ ok: true });
  expect(await page.locator('audio').evaluate((el: HTMLAudioElement) => el.currentTime)).toBe(170);
  await run(page, 'control', { action: 'seek', seconds: -999 });
  expect(await page.locator('audio').evaluate((el: HTMLAudioElement) => el.currentTime)).toBe(10);
  expect(await run(page, 'control', { action: 'volume', volume: 4 })).toMatchObject({ ok: false });
  await run(page, 'control', { action: 'volume', volume: 0.3 }); await run(page, 'control', { action: 'mute', enabled: true });
  expect(await run(page, 'observe')).toMatchObject({ volume: 0.3, muted: true });
});

test('read-only slider roles are never assigned fictitious volume values', async ({ page }) => {
  await fixture(page, '<div role="slider" aria-label="Volume" aria-valuenow="50"></div>');
  expect(await run(page, 'control', { action: 'volume', volume: 0.8 })).toMatchObject({ ok: false });
  expect(await page.locator('[role=slider]').getAttribute('aria-valuenow')).toBe('50');
});

test('shuffle and repeat compare explicit states and stop if transitions are unconfirmed', async ({ page }) => {
  await fixture(page, `<button data-testid="control-button-shuffle" aria-label="Enable shuffle" aria-pressed="false" onclick="this.setAttribute('aria-pressed','true');window.shuffle=(window.shuffle||0)+1">Shuffle</button>
    <button data-testid="control-button-repeat" aria-label="Enable repeat" onclick="const a=this.getAttribute('aria-label');this.setAttribute('aria-label',a==='Enable repeat'?'Enable repeat one':a==='Enable repeat one'?'Disable repeat':'Enable repeat');window.repeat=(window.repeat||0)+1">Repeat</button>`);
  await run(page, 'control', { action: 'shuffle', enabled: true }); await run(page, 'control', { action: 'shuffle', enabled: true });
  expect(await page.evaluate(() => (window as any).shuffle)).toBe(1);
  expect(await run(page, 'control', { action: 'repeat', repeatMode: 'track' })).toEqual({ ok: true });
  expect(await page.evaluate(() => (window as any).repeat)).toBe(2);
  expect(await run(page, 'observe')).toMatchObject({ shuffle: true, repeatMode: 'track' });
  await page.locator('[data-testid=control-button-repeat]').evaluate(el => el.removeAttribute('onclick'));
  expect(await run(page, 'control', { action: 'repeat', repeatMode: 'off' })).toMatchObject({ ok: false, category: 'control_not_confirmed' });
});

test('provider errors preserve distinct authentication and protected-content outcomes', async ({ page }) => {
  for (const [text, category] of [['Browser not supported', 'unsupported_browser'], ['Protected content license error', 'protected_playback_failed'], ['Premium required for this playback', 'premium_required'], ['Log in to play', 'authentication_required']]) {
    await fixture(page, `<div role="alert">${text}</div>`);
    expect(await run(page, 'observe')).toMatchObject({ state: 'unavailable', category });
  }
});

test('autoplay denial is failure, not optimistic playing', async ({ page }) => {
  await fixture(page, '<audio></audio>');
  await page.evaluate(() => { document.querySelector('audio')!.play = () => Promise.reject(new DOMException('Gesture needed', 'NotAllowedError')); });
  expect(await run(page, 'control', { action: 'resume' })).toEqual({ ok: false, category: 'autoplay_blocked' });
});

test('real manual play allows suspension release while browse and unrelated controls do not', async ({ page }) => {
  await fixture(page, `<button id="play" aria-label="Play Focus">▶</button><button id="pause" aria-label="Pause">Pause</button><button id="queue" aria-label="Open queue">Queue</button><footer><button id="resume" data-testid="control-button-playpause" aria-label="Play">Play</button></footer><a id="link" href="/playlist/${playlist}">Focus</a>`);
  const hit = async (selector: string) => { const rect = await page.locator(selector).boundingBox(); return run(page, 'manualIntent', { x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2, width: 1280, height: 800 }); };
  expect(await hit('#play')).toMatchObject({ allowPlayback: true, action: 'play' });
  expect(await hit('#resume')).toMatchObject({ allowPlayback: true, action: 'resume' });
  expect(await hit('#pause')).toMatchObject({ allowPlayback: false });
  expect(await hit('#queue')).toMatchObject({ allowPlayback: false });
  expect(await hit('#link')).toMatchObject({ allowPlayback: false, navigationURL: `https://open.spotify.com/playlist/${playlist}` });
});

test('adapter scripts contain no provider API, storage or token access', async () => {
  expect(swift).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|document\.cookie|access_token|sp_dc/);
});
