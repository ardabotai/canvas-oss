import {test, expect} from '@playwright/test';

// Test-only authored boards. The browser has no built-in template catalog.
const boards = {
  weather: `import {Screen,Heading,LineChart,Status} from '@nova/components';
    export default function Weather({data}) {
      return <Screen><Heading title={data.location}/>
        <LineChart label="Temperature" values={data.hourly.map(h=>h.temp)}
          labels={data.hourly.map(h=>h.label)} nowIndex={data.hourlyNowIndex}/>
        <Status>24h temp</Status></Screen>;
    }`,
  clock: `import {Screen,Heading,Metric} from '@nova/components';
    export default function Clock({data}) {
      return <Screen><Heading eyebrow="Clock" title="Local time"/>
        <Metric label="Time" value={new Date(data.now).toLocaleTimeString()}/></Screen>;
    }`,
  countdown: `import {Screen,Heading,Metric} from '@nova/components';
    export default function Countdown({data}) {
      return <Screen><Heading title={data.title}/>
        <Metric label="Remaining" value={(Date.parse(data.target)-data.now)/1000} unit="s"/></Screen>;
    }`,
};

const kitSource = `import React from 'react';
import {Screen, Stack, Grid, Heading, Metric, Status, Card, CardHeader, CardTitle, CardContent, Badge, Separator, Button, Sparkline, BarChart, AreaChart, PieChart} from '@nova/components';
export default function KitBoard({state, actions}) {
  const series = [12, 18, 16, 22, 20, 28];
  return <Screen>
    <Heading title="Kit board" eyebrow="Nova" subtitle="Monochrome primitives" />
    <Stack fill>
      <Grid>
        <Card>
          <CardHeader><CardTitle>Metrics</CardTitle></CardHeader>
          <CardContent>
            <Metric label="Count" value={state.count || 0} />
            <Sparkline values={series} label="Spark" />
            <Badge>Live</Badge>
          </CardContent>
        </Card>
        <Card>
          <Separator />
          <BarChart values={series} label="Bars" />
          <AreaChart values={series} label="Area" />
          <PieChart slices={[{label:'A',value:3},{label:'B',value:2}]} label="Share" />
        </Card>
      </Grid>
      <Button onPress={() => actions.setState({count: (state.count || 0) + 1})}>Add one</Button>
      <Status>Saved on this device</Status>
    </Stack>
  </Screen>;
}`;

function payload(id: string, source: string, state: Record<string, unknown> = {}, data: Record<string, unknown> = {}) {
  return {
    presentation: 'phone' as const,
    safeArea: {top: 60, right: 0, bottom: 34, left: 0},
    instanceID: id,
    sceneRevision: 1,
    state: {revision: 0, value: state},
    data,
    artifact: {
      id,
      definition: {
        id: 'generated-' + id,
        version: 1,
        title: id,
        description: 'Kit fixture',
        examples: [],
        paramsSchema: {type: 'object', properties: {}, additionalProperties: false},
        dataAdapters: [],
        actions: [],
        renderer: 'generated',
        artifactID: id
      },
      source,
      initialParams: {},
      examples: [{}],
      sources: [],
      stateSchema: {type: 'object', additionalProperties: true},
      initialState: state
    }
  };
}

async function boot(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    (window as any).__messages = [];
    (window as any).webkit = {messageHandlers: {lens: {postMessage: (message: unknown) => (window as any).__messages.push(message)}}};
  });
  await page.goto('/artifact.html');
  await page.waitForFunction(() => !!(window as any).lensNext);
}

test('freeform kit import resolves and paints several primitives', async ({page}) => {
  await page.setViewportSize({width: 402, height: 874});
  await boot(page);
  const external: string[] = [];
  page.on('request', request => {
    if (!request.url().startsWith('http://127.0.0.1:4178') && !request.url().startsWith('blob:')) external.push(request.url());
  });
  await page.evaluate(p => window.lensNext.artifact?.(p), payload('kit-board', kitSource, {count: 2}));
  await expect(page.getByRole('heading', {name: 'Kit board'})).toBeVisible();
  await expect(page.getByRole('img', {name: 'Spark'})).toBeVisible();
  await expect(page.getByRole('img', {name: 'Bars'})).toBeVisible();
  await expect(page.getByRole('img', {name: 'Area'})).toBeVisible();
  await expect(page.getByRole('img', {name: 'Share'})).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__messages.some((m: any) => m.type === 'render.receipt' && m.payload.status === 'paint'))).toBe(true);
  expect(external).toEqual([]);
});

test('same-source data updates re-render charts without a new compile error', async ({page}) => {
  await page.setViewportSize({width: 402, height: 874});
  await boot(page);
  const source = `import React from 'react';
import {Screen, Heading, Metric, Sparkline} from '@nova/components';
export default function Live({data}) {
  const temps = data.temps || [];
  return <Screen>
    <Heading title="Live weather" />
    <Metric label="Temp" value={temps[temps.length-1] || '—'} unit="°" />
    <Sparkline values={temps} label="Hours" />
  </Screen>;
}`;
  const first = payload('live-weather', source, {}, {temps: [50, 52, 54]});
  await page.evaluate(p => window.lensNext.artifact?.(p), first);
  await expect(page.locator('.nova-metric')).toContainText('54');
  await expect.poll(() => page.evaluate(() => (window as any).__messages.some((m: any) => m.type === 'render.receipt' && m.payload.status === 'paint'))).toBe(true);
  await page.evaluate(p => window.lensNext.artifact?.(p), {...first, sceneRevision: 2, data: {temps: [60, 62, 68]}});
  await expect(page.locator('.nova-metric')).toContainText('68');
  await expect(page.getByRole('img', {name: 'Hours'})).toBeVisible();
  expect(await page.evaluate(() => (window as any).__messages.some((m: any) => m.type === 'render.receipt' && m.payload.status === 'error'))).toBe(false);
});

for (const [name, source] of Object.entries(boards)) {
  test(`authored ${name} board imports @nova/components and paints`, async ({page}) => {
    await page.setViewportSize({width: 1280, height: 720});
    await boot(page);
    const now = Date.UTC(2026, 9, 2, 18, 4, 12);
    const data = name === 'weather'
      ? {
          location: 'Boston',
          units: 'fahrenheit',
          locale: 'en-US',
          temperature: 54,
          condition: 'Partly cloudy',
          icon: 'partly',
          moonPhase: 'waxing crescent',
          moonIllumination: 0.3,
          high: 58,
          low: 46,
          humidity: 40,
          windSpeed: 8,
          hourlyNowIndex: 5,
          hourly: Array.from({length: 24}, (_, i) => ({
            label: String((i + 7) % 24) + 'h',
            temp: 48 + (i % 7),
            precip: (i * 3) % 40,
            wind: 5 + (i % 6),
          })),
          forecast: [{label: 'Sat', temp: 56, condition: 'Clear'}],
        }
      : name === 'countdown'
      ? {now, title: 'Launch', target: new Date(Date.UTC(2026, 9, 2, 18, 9, 12)).toISOString()}
      : {now};
    await page.evaluate(p => window.lensNext.artifact?.(p), payload(name, source, {}, data));
    await expect.poll(() => page.evaluate(() => (window as any).__messages.filter((m: any) => m.type === 'render.receipt').at(-1)?.payload.status)).toBe('paint');
    if (name === 'weather') {
      await expect(page.getByRole('heading', {name: 'Boston'})).toBeVisible();
      await expect(page.locator('.nova-chart-axes, .nova-linechart')).toBeVisible();
      await expect(page.locator('.nova-status').filter({hasText: /24h temp|24h precip|24h wind/})).toBeVisible();
    }
    // Heading eyebrow is <small>, title is <h1> (zone / Launch)
    if (name === 'clock') {
      await expect(page.locator('.nova-heading small')).toHaveText('Clock');
      await expect(page.getByRole('heading', {level: 1, name: 'Local time'})).toBeVisible();
    }
    if (name === 'countdown') await expect(page.getByRole('heading', {level: 1, name: 'Launch'})).toBeVisible();
  });
}
