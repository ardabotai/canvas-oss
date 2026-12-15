import { test, expect, type Page } from '@playwright/test';

const candidate = (kind: string, id: string, title: string) => ({ id: `${kind}:${id}`, title, kind, provider: 'spotify', canonicalURL: `https://open.spotify.com/${kind}/${id}`, observedAt: 1789800000, pageRevision: 4, aliases: [] });
const track = candidate('track', '1234567890123456789012', 'Ocean Drive');
const playlist = candidate('playlist', '2234567890123456789012', 'Evening Jazz');
const album = candidate('album', '3234567890123456789012', 'Night Lights');
const media = { provider: 'spotify', sessionID: 'spotify-session', instanceID: 'music-view', commandRevision: 8, pageRevision: 4, phase: 'playing', desiredPlayback: 'playing', observedPlayback: 'playing', currentCandidate: playlist, nowPlaying: track, candidates: [playlist, album, track], queue: [], guide: [], volume: .6, muted: false, authState: 'signedIn', currentTime: 38, duration: 240, shuffle: false, repeatMode: 'off', availableControls: ['pause', 'resume', 'next', 'previous', 'seek', 'volume', 'mute', 'shuffle', 'repeat'], isVisible: true };
const definition = { id: 'spotify', version: 1, title: 'Spotify', description: 'Music inside Nova', examples: [], paramsSchema: {}, dataAdapters: [], actions: [], renderer: 'music', liveUpdate: { mode: 'stream', intervalSeconds: 1, staleAfterSeconds: 3 } };
const view = { id: 'music-view', definitionID: 'spotify', definitionVersion: 1, title: 'Spotify', params: {}, data: { status: 'ready', value: {}, sources: [] } };
const scene = { id: 'spotify', revision: 1, layout: 'focus', preview: false, focusedInstanceID: view.id, instances: [view] };
async function boot(page: Page, snapshot: any = media) {
  await page.addInitScript(() => { (window as any).__messages = []; (window as any).webkit = { messageHandlers: { lens: { postMessage: (message: unknown) => (window as any).__messages.push(message) } } }; });
  await page.goto('/'); await page.waitForFunction(() => !!window.lensNext);
  await page.evaluate(state => window.lensNext.update?.(state as any), { scene, catalog: [definition], media: snapshot });
}
const messages = (page: Page) => page.evaluate(() => (window as any).__messages.filter((message: any) => message.type === 'media.request'));

test('Spotify panel shows native observations and sends grounded controls with session authority', async ({ page }) => {
  await boot(page);
  await expect(page.getByRole('heading', { name: 'Ocean Drive', exact: true })).toBeVisible();
  await expect(page.getByText('playlist · Evening Jazz', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Track position')).toContainText('0:38');
  await expect(page.getByLabel('Track position')).toContainText('4:00');
  await page.screenshot({ path: `test-results/spotify-${test.info().project.name}.png` });
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  expect(await messages(page)).toContainEqual({ type: 'media.request', payload: { intent: { provider: 'spotify', action: 'pause' }, sessionID: 'spotify-session', commandRevision: 8 } });
  await page.getByRole('button', { name: /Night Lights/ }).click();
  expect(await messages(page)).toContainEqual({ type: 'media.request', payload: { intent: { provider: 'spotify', action: 'select', candidateID: album.id }, sessionID: 'spotify-session', commandRevision: 8 } });
  await expect(page.locator('video,audio,iframe')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__messages.some((m: any) => m.type === 'render.receipt' && m.payload.instanceID === 'music-view'))).toBe(false);
});

test('search is read-only, uses typed music filters and library remains a native request', async ({ page }) => {
  await boot(page);
  await page.getByRole('textbox', { name: 'Search Spotify' }).fill('Lo-fi evening');
  await page.getByRole('combobox', { name: 'Spotify search type' }).selectOption('playlist');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('button', { name: 'My playlists' }).click();
  expect(await messages(page)).toEqual([
    { type: 'media.request', payload: { intent: { provider: 'spotify', action: 'search', query: 'Lo-fi evening', kind: 'playlist' }, sessionID: 'spotify-session', commandRevision: 8 } },
    { type: 'media.request', payload: { intent: { provider: 'spotify', action: 'library', kind: 'playlist', library: true }, sessionID: 'spotify-session', commandRevision: 8 } },
  ]);
});

test('unknown account state allows native library resolution without claiming sign-in', async ({ page }) => {
  await boot(page, { ...media, authState: 'unknown', phase: 'ready', observedPlayback: 'unknown', availableControls: [] });
  await expect(page.getByRole('button', { name: 'My playlists' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Open Spotify & sign in' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'My playlists' }).click();
  expect(await messages(page)).toEqual([{ type: 'media.request', payload: { intent: { provider: 'spotify', action: 'library', kind: 'playlist', library: true }, sessionID: 'spotify-session', commandRevision: 8 } }]);
  await page.evaluate(media => window.lensNext.update?.({ media } as any), { ...media, commandRevision: 9, authState: 'signedOut', phase: 'requiresAuth', availableControls: [] });
  await expect(page.getByRole('button', { name: 'My playlists' })).toBeDisabled();
  await expect(page.getByRole('status')).toContainText('Sign in');
});

test('live track updates preserve search entry and ignore older command observations', async ({ page }) => {
  await boot(page);
  const input = page.getByRole('textbox', { name: 'Search Spotify' });
  await input.fill('My next playlist');
  await page.getByRole('combobox', { name: 'Spotify search type' }).selectOption('playlist');
  await input.focus();
  const nextTrack = candidate('track', '4234567890123456789012', 'Morning Light');
  await page.evaluate(media => window.lensNext.update?.({ media } as any), { ...media, nowPlaying: nextTrack, currentTime: 1, commandRevision: 9, observedPlayback: 'paused', phase: 'paused' });
  await expect(page.getByRole('heading', { name: 'Morning Light' })).toBeVisible();
  await expect(input).toHaveValue('My next playlist'); await expect(input).toBeFocused();
  await expect(page.getByRole('combobox', { name: 'Spotify search type' })).toHaveValue('playlist');
  await page.evaluate(media => window.lensNext.update?.({ media } as any), { ...media, commandRevision: 8 });
  await expect(page.getByRole('heading', { name: 'Morning Light' })).toBeVisible();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  expect((await messages(page)).at(-1).payload).toEqual({ intent: { provider: 'spotify', action: 'resume' }, sessionID: 'spotify-session', commandRevision: 9 });
});

test('unsupported playback and expired sign-in preserve honest status and account recovery', async ({ page }) => {
  await boot(page, { ...media, phase: 'unavailable', observedPlayback: 'unavailable', availableControls: [], message: 'Protected playback unavailable in this browser.' });
  await expect(page.getByRole('status')).toHaveText('Protected playback unavailable in this browser.');
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Next track' })).toBeDisabled();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  expect((await messages(page)).at(-1).payload.intent.action).toBe('stop');
  await page.evaluate(media => window.lensNext.update?.({ media } as any), { ...media, commandRevision: 9, phase: 'requiresAuth', authState: 'signedOut', availableControls: undefined, message: undefined });
  await expect(page.getByRole('status')).toContainText('Sign in');
  await expect(page.getByRole('button', { name: 'My playlists' })).toBeDisabled();
  await page.getByRole('button', { name: 'Open Spotify & sign in' }).click();
  expect(await page.evaluate(() => (window as any).__messages)).toContainEqual({ type: 'media.connect', payload: { provider: 'spotify' } });
});

test('shuffle, repeat, seek and volume use bounded explicit settings without toggling playback', async ({ page }) => {
  await boot(page);
  await page.getByRole('button', { name: 'Shuffle off' }).click();
  await page.getByRole('button', { name: 'Repeat off' }).click();
  await page.getByRole('button', { name: 'Back thirty seconds' }).click();
  await page.getByRole('button', { name: 'Spotify volume down' }).click();
  await page.getByRole('button', { name: 'Mute', exact: true }).click();
  expect((await messages(page)).map((message: any) => message.payload.intent)).toEqual([
    { provider: 'spotify', action: 'shuffle', enabled: true }, { provider: 'spotify', action: 'repeat', repeatMode: 'context' },
    { provider: 'spotify', action: 'seek', seconds: -30 }, { provider: 'spotify', action: 'volume', volume: .5 }, { provider: 'spotify', action: 'mute', enabled: true },
  ]);
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});

test('malformed results are not playable and a different provider cannot lend Spotify controls', async ({ page }) => {
  await boot(page, { ...media, candidates: [{ ...track, title: 'Untrusted result', canonicalURL: 'https://evil.invalid/play' }, { ...album, pageRevision: 3 }, playlist] });
  await expect(page.getByText('Untrusted result')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Night Lights/ })).toBeDisabled();
  await page.evaluate(media => window.lensNext.update?.({ media } as any), { ...media, provider: 'youtube', sessionID: 'youtube-session' });
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'My playlists' })).toBeDisabled();
  await expect(page.getByRole('status')).toContainText('Open Spotify');
});

test('full-screen Spotify leaves a native player region and home can open it silently', async ({ page }) => {
  await boot(page); await page.setViewportSize({ width: 2560, height: 1440 });
  const panel = await page.getByRole('complementary', { name: 'Spotify controls' }).boundingBox();
  expect(panel?.x).toBeCloseTo(2560-350*2560/1920,0); expect(panel?.width).toBeCloseTo(350*2560/1920,0); expect(panel?.height).toBe(1440);
  await page.evaluate(() => window.lensNext.update?.({ scene: { id: 'home', revision: 2, instances: [], layout: 'focus', preview: false } }));
  await page.getByRole('button', { name: 'Open Spotify', exact: true }).click();
  expect(await page.evaluate(() => (window as any).__messages)).toContainEqual({ type: 'intent', payload: { text: 'Open Spotify' } });
});

test('host startup failures keep the exact blocker and sign-in recovery inside the component', async ({ page }) => {
  await boot(page, null);
  await page.evaluate(({ scene, view }) => window.lensNext.update?.({ scene: { ...scene, revision: 2, instances: [{ ...view, data: { status: 'unavailable', value: {}, sources: [], message: 'Spotify could not open its provider session.' } }] } } as any), { scene, view });
  await expect(page.getByRole('status')).toHaveText('Spotify could not open its provider session.');
  await expect(page.getByRole('button', { name: 'Open Spotify & sign in' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Resume', exact: true })).toBeDisabled();
});
