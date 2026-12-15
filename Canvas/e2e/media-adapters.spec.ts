import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Execute the production, fixed Swift-embedded scripts against offline DOM fixtures.
// This proves adapter behavior only, never Google account or protected-media support.
const swift = readFileSync(new URL('../../Sources/LensNextApp/MediaDOMScripts.swift', import.meta.url), 'utf8');
const scripts = Object.fromEntries([...swift.matchAll(/static let (\w+) = #"""([\s\S]*?)"""#/g)].map(match => [match[1], match[2]]));
async function fixture(page: Page, html: string, origin = 'https://www.youtube.com/') {
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(origin);
}
async function run(page: Page, name: string, args: Record<string, unknown> = {}) {
  return page.evaluate(async ({ source, args }) => {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    return new AsyncFunction(...Object.keys(args), source)(...Object.values(args));
  }, { source: `${scripts.guardOrigin}\n${scripts[name]}`, args });
}

test('YouTube resolves visible canonical videos, deduplicates, and rejects unrelated links', async ({ page }) => {
  await fixture(page, `<a href="/watch?v=abcDEF012_-&list=tracking" title="First observed video">thumbnail</a>
    <a href="/watch?v=abcDEF012_-">Duplicate</a><a href="https://evil.example/watch?v=abcDEF012_2">External</a>
    <a href="/watch?v=short">Malformed</a><a style="display:none" href="/watch?v=abcDEF012_3">Hidden</a>
    <a href="/watch?v=abcDEF012_4" aria-label="Second observed video">result</a>`);
  const result = await run(page, 'resolve', { provider: 'youtube', query: 'anything' });
  expect(result.candidates).toEqual([
    { id: 'abcDEF012_-', title: 'First observed video', canonicalURL: 'https://www.youtube.com/watch?v=abcDEF012_-', kind: 'video', aliases: [], creatorName: '', creatorVerified: false },
    { id: 'abcDEF012_4', title: 'Second observed video', canonicalURL: 'https://www.youtube.com/watch?v=abcDEF012_4', kind: 'video', aliases: [], creatorName: '', creatorVerified: false },
  ]);
});

test('TV resolution uses observed guide links and keeps the full guide for navigation', async ({ page }) => {
  await fixture(page, `<a href="/watch/channel-7">Seven News</a><a href="/watch/channel-8">Eight Sports</a>
    <a href="https://evil.example/watch/channel-9">Seven Fake</a><button>Unresolved Channel</button>`, 'https://tv.youtube.com/');
  const result = await run(page, 'resolve', { provider: 'youtube_tv', query: 'seven' });
  expect(result.candidates).toHaveLength(1);
  expect(result.candidates[0].canonicalURL).toBe('https://tv.youtube.com/watch/channel-7');
  expect(result.guide).toHaveLength(2);
  const missing = await run(page, 'resolve', { provider: 'youtube_tv', query: 'Unresolved' });
  expect(missing.candidates).toEqual([]);
});

test('authentication pages are rejected before DOM inspection', async ({ page }) => {
  await fixture(page, '<input type="password" value="fixture-private">', 'https://accounts.google.com/');
  await page.evaluate(() => { document.querySelectorAll = () => { throw new Error('AUTH_DOM_WAS_INSPECTED'); }; });
  await expect(run(page, 'resolve', { provider: 'youtube', query: '' })).rejects.toThrow('PROVIDER_ORIGIN_REQUIRED');
  await expect(run(page, 'observe')).rejects.toThrow('PROVIDER_ORIGIN_REQUIRED');
  await expect(run(page, 'control', { action: 'resume' })).rejects.toThrow('PROVIDER_ORIGIN_REQUIRED');
});

test('TV sign-in and missing search controls are explicit results', async ({ page }) => {
  await fixture(page, '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>', 'https://tv.youtube.com/');
  expect((await run(page, 'resolve', { provider: 'youtube_tv', query: 'news' })).requiresAuth).toBe(true);
  expect(await run(page, 'searchTV', { query: 'news' })).toEqual({ opened: false, submitted: false });
});

test('TV input adapter passes a query as data through visible provider controls', async ({ page }) => {
  await fixture(page, '<input type="search" aria-label="Search">', 'https://tv.youtube.com/');
  const query = `news "; window.untrustedExecuted = true; //`;
  expect(await run(page, 'searchTV', { query })).toEqual({ opened: true, submitted: true });
  expect(await page.locator('input').inputValue()).toBe(query);
  expect(await page.evaluate(() => (window as any).untrustedExecuted)).toBeUndefined();
});

test('play() rejection is a reported failure, never optimistic playing', async ({ page }) => {
  await fixture(page, '<video></video>');
  await page.evaluate(() => {
    document.querySelector('video')!.play = () => Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
  });
  expect(await run(page, 'control', { action: 'play' })).toEqual({ ok: false, category: 'autoplay_blocked' });
  expect((await run(page, 'observe')).state).toBe('paused');
});

test('controls clamp relative seek and validate volume without interpreting user code', async ({ page }) => {
  await fixture(page, '<video></video>');
  await page.evaluate(() => {
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'duration', { value: 120 });
    Object.defineProperty(video, 'currentTime', { value: 70, writable: true });
    Object.defineProperty(video, 'seekable', { value: { length: 1, start: () => 10, end: () => 100 } });
  });
  expect(await run(page, 'control', { action: 'seek', seconds: 300 })).toEqual({ ok: true });
  expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(100);
  expect(await run(page, 'control', { action: 'seek', seconds: -300 })).toEqual({ ok: true });
  expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(10);
  expect(await run(page, 'control', { action: 'volume', volume: 2 })).toEqual({ ok: false, category: 'invalid_volume' });
  expect(await run(page, 'control', { action: 'mute', enabled: true })).toEqual({ ok: true });
  expect((await run(page, 'observe')).muted).toBe(true);
});

test('advertisement is loading, not proof of requested content playback', async ({ page }) => {
  await fixture(page, '<div class="html5-video-player ad-showing"><video></video></div>');
  await page.evaluate(() => Object.defineProperty(document.querySelector('video'), 'paused', { value: false }));
  const result = await run(page, 'observe');
  expect(result.state).toBe('loading');
  expect(result.category).toBe('advertisement');
  expect(result.currentTime).toBeUndefined();
});

test('provider browser, location and protected-playback failures remain distinct', async ({ page }) => {
  for (const [text, category] of [['Browser not supported', 'unsupported_browser'], ['Verify your location', 'location_required'], ['Protected content license error', 'protected_playback_failed']]) {
    await fixture(page, `<div role="alert">${text}</div>`);
    const result = await run(page, 'observe');
    expect(result.state).toBe('unavailable'); expect(result.category).toBe(category);
  }
});

test('only an observed verified matching creator changes provider result order', async ({ page }) => {
  await fixture(page, `<ytd-video-renderer><a href="/watch?v=abcDEF012_1">Provider first</a><a href="/@fan">Fan clips</a></ytd-video-renderer>
    <ytd-video-renderer><a href="/watch?v=abcDEF012_2">Blippi official result</a><a href="/@blippi">Blippi</a><span aria-label="Verified">✓</span></ytd-video-renderer>
    <ytd-video-renderer><a href="/watch?v=abcDEF012_3">Unverified name match</a><a href="/@another">Blippi</a></ytd-video-renderer>
    <ytd-video-renderer><a href="/watch?v=abcDEF012_4">Different verified creator</a><a href="/@other">Another Creator</a><span aria-label="Verified">✓</span></ytd-video-renderer>`);
  const matching = await run(page, 'resolve', { provider: 'youtube', query: 'Blippi videos' });
  expect(matching.candidates.map((item: any) => item.id)).toEqual(['abcDEF012_2', 'abcDEF012_1', 'abcDEF012_3', 'abcDEF012_4']);
  expect(matching.candidates[0]).toMatchObject({ creatorName: 'Blippi', creatorVerified: true });
  const otherQuery = await run(page, 'resolve', { provider: 'youtube', query: 'science experiments' });
  expect(otherQuery.candidates.map((item: any) => item.id)).toEqual(['abcDEF012_1', 'abcDEF012_2', 'abcDEF012_3', 'abcDEF012_4']);
});

test('seek selects an actual available range rather than a gap', async ({ page }) => {
  await fixture(page, '<video></video>');
  await page.evaluate(() => {
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'currentTime', { value: 5, writable: true });
    Object.defineProperty(video, 'seekable', { value: { length: 2, start: (i: number) => [0, 20][i], end: (i: number) => [10, 40][i] } });
  });
  await run(page, 'control', { action: 'seek', seconds: 10 });
  expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(20);
  await run(page, 'control', { action: 'seek', seconds: -5 });
  expect(await page.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBe(10);
});

test('manual selection requires the current player identity and distinguishes advertisements', async ({ page }) => {
  await fixture(page, '<h1>Observed selection</h1><ytd-watch-flexy video-id="abcDEF012_1"><video></video></ytd-watch-flexy>', 'https://www.youtube.com/watch?v=abcDEF012_1');
  await page.evaluate(() => Object.defineProperty(document.querySelector('video'), 'readyState', { value: 2 }));
  const selection = await run(page, 'currentSelection', { provider: 'youtube' });
  expect(selection).toMatchObject({ candidate: { id: 'abcDEF012_1', title: 'Observed selection', canonicalURL: 'https://www.youtube.com/watch?v=abcDEF012_1' }, state: 'paused', advertisement: false });
  await page.locator('ytd-watch-flexy').evaluate(el => el.setAttribute('video-id', 'abcDEF012_2'));
  expect(await run(page, 'currentSelection', { provider: 'youtube' })).toEqual({ candidate: null });
  await page.locator('ytd-watch-flexy').evaluate(el => { el.setAttribute('video-id', 'abcDEF012_1'); el.className = 'html5-video-player ad-showing'; });
  expect(await run(page, 'currentSelection', { provider: 'youtube' })).toMatchObject({ advertisement: true, state: 'loading' });
});

test('ordinary page clicks cannot unsuspend playback after Stop', async ({ page }) => {
  await fixture(page, '<button id="other">Settings</button><button id="play" aria-label="Play (k)">▶</button><video></video>');
  const hit = async (selector: string) => {
    const rect = await page.locator(selector).boundingBox();
    return run(page, 'manualIntent', { x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2, width: 1280, height: 800 });
  };
  expect(await hit('#other')).toMatchObject({ allowPlayback: false });
  expect(await hit('#play')).toMatchObject({ allowPlayback: true, kind: 'play' });
});

test('trusted-pointer watch navigation retains only the observed safe destination', async ({ page }) => {
  await fixture(page, '<a id="watch" href="/watch?v=abcDEF012_1">Watch</a><a id="external" href="https://evil.example/watch?v=abcDEF012_1">Other</a>');
  const hit = async (selector: string) => {
    const rect = await page.locator(selector).boundingBox();
    return run(page, 'manualIntent', { x: rect!.x + rect!.width / 2, y: rect!.y + rect!.height / 2, width: 1280, height: 800 });
  };
  expect(await hit('#watch')).toEqual({ allowPlayback: true, kind: 'watch', navigationURL: 'https://www.youtube.com/watch?v=abcDEF012_1' });
  expect(await hit('#external')).toEqual({ allowPlayback: false, kind: 'watch' });
});

test('first-party sign-in paths also receive no provider inspection', async ({ page }) => {
  await fixture(page, '<h1>Private sign-in form</h1><video></video>', 'https://www.youtube.com/signin');
  await page.evaluate(() => { document.querySelectorAll = () => { throw new Error('AUTH_DOM_WAS_INSPECTED'); }; });
  await expect(run(page, 'currentSelection', { provider: 'youtube' })).rejects.toThrow('PROVIDER_ORIGIN_REQUIRED');
});
