import manifest from './component-library.json';
import {readFileSync} from 'node:fs';
import {describe,it,expect} from 'vitest';
import * as components from './index';
import {fileURLToPath} from 'node:url';

const css = readFileSync(fileURLToPath(new URL('./library.css', import.meta.url)), 'utf8');
const tokens = readFileSync(fileURLToPath(new URL('../tokens.css', import.meta.url)), 'utf8');

describe('bundled component catalog',()=>{
  it('advertises exactly the shipped public exports',()=>{
    expect(manifest.module).toBe('@nova/components');
    expect(manifest.version).toBe(1);
    expect(manifest.exports).toEqual(Object.keys(components).sort());
    for(const value of Object.values(components))expect(typeof value).toBe('function');
  });
  it('keeps v1 primitives and ships chart building blocks',()=>{
    for (const name of ['Screen','Stack','Grid','Heading','Metric','Status','EmptyState','Button','LineChart','BarChart','Sparkline','AreaChart','PieChart','Card','Badge','Separator','useLiveData','useLiveState']) {
      expect(components).toHaveProperty(name);
      expect(manifest.exports).toContain(name);
    }
  });
  it('charts accept empty series without throwing',()=>{
    expect(() => components.Sparkline({values:[], label:'Hours'})).not.toThrow();
    expect(() => components.BarChart({values:[], label:'Bars'})).not.toThrow();
    expect(() => components.AreaChart({values:[], label:'Area'})).not.toThrow();
    expect(() => components.PieChart({slices:[], label:'Share'})).not.toThrow();
    expect(() => components.LineChart({values:[], label:'Line'})).not.toThrow();
  });
  it('is Nova monochrome 8-bit, not a colorful shadcn theme',()=>{
    expect(manifest.purpose).toMatch(/monochrome 8-bit/i);
    expect(manifest.compositionRules.some(rule => /monochrome 8-bit/i.test(rule))).toBe(true);
    expect(tokens).toContain('--mint:#ffffff');
    expect(tokens).toContain('--bg:#000000');
    expect(tokens).toContain('--control-radius:0px');
    expect(css).not.toMatch(/oklch\(/);
    expect(css).not.toMatch(/--color-primary:\s*(blue|hsl|oklch)/i);
    expect(css).toContain('Nova 8-bit mono');
  });
  it('charts handle negatives and single-slice pies without invalid SVG',()=>{
    const bar = components.BarChart({values:[-5,0,5], label:'Bars'}) as any;
    expect(JSON.stringify(bar)).not.toMatch(/"height":-/);
    const pie = components.PieChart({slices:[{label:'All',value:1}], label:'Share'}) as any;
    expect(JSON.stringify(pie)).toMatch(/circle/);
  });
  it('aligns labels and nowIndex after truncating/filtering values',()=>{
    const values = Array.from({length: 130}, (_, i) => i + 1);
    values[2] = Number.NaN;
    const labels = values.map((_, i) => 'T' + i);
    const line = components.LineChart({values, labels, label:'align', nowIndex:5, showAxes:true}) as any;
    // slice(-128) starts at original index 2; NaN at 2 skipped ⇒ first clean is value 4 (orig 3) label T3
    // nowIndex 5 survives → mapped into clean
    expect(line.props.xLabels.join('')).toMatch(/T/);
    expect(line.props.xLabels.join('')).not.toMatch(/^T0/);
    const html = JSON.stringify(line.type(line.props));
    expect(html).toMatch(/nova-chart-now/);
  });
  it('BarChart and AreaChart align labels after filtering holes',()=>{
    const values = [10, Number.NaN, 30, 40];
    const labels = ['H0','H1','H2','H3'];
    for (const Chart of [components.BarChart, components.AreaChart]) {
      const el = Chart({values, labels, label:'holes', showAxes:true}) as any;
      expect(el.props.xLabels).toEqual(['H0','H2','H3']);
    }
  });

  it('never puts NOW on the X axis when nowIndex is set — pulsing dot only',()=>{
    const line = components.LineChart({values:[10,20,30,40], label:'24h', labels:['1p','NOW','3p','4p'], unit:'°F', nowIndex:1, pulseNow:true}) as any;
    // LineChart returns <ChartFrame xLabels={...} />; blank at nowIndex, never the word NOW.
    expect(line.props.xLabels).toEqual(['1p', '', '3p', '4p']);
    const framed = line.type(line.props) as any;
    const html = JSON.stringify(framed);
    expect(html).not.toMatch(/NOW/);
    expect(html).toMatch(/nova-chart-now-pulse/);
  });
  it('LineChart shows point value labels every N samples',()=>{
    const values = Array.from({length: 24}, (_, i) => 60 + i);
    const line = components.LineChart({values, label:'24h', unit:'°F', valueLabelEvery:4, showAxes:true}) as any;
    const kids = Array.isArray(line.props.children) ? line.props.children : [line.props.children];
    const overlay = kids.find((c: any) => c && c.props && c.props.className === 'nova-chart-value-labels');
    expect(overlay).toBeTruthy();
    // ends + every 4th → indices 0,4,8,12,16,20,23 = 7 labels
    expect(overlay.props.children.length).toBe(7);
    expect(overlay.props.children[0].props.children).toBe('60');
  });

  it('LineChart keeps value labels near the plot top inside the clipped frame',()=>{
    const line = components.LineChart({values:[0, 50, 100, 50, 0], label:'Wind', unit:'mph', valueLabelEvery:1}) as any;
    const kids = Array.isArray(line.props.children) ? line.props.children : [line.props.children];
    const overlay = kids.find((c: any) => c && c.props && c.props.className === 'nova-chart-value-labels');
    const labels = overlay.props.children.map((span: any) => [span.props.children, span.props.className]);
    // The peak (top of the plot) flips below its point; low points stay above.
    expect(labels).toEqual([['0', undefined], ['50', undefined], ['100', 'nova-chart-value-below'], ['50', undefined], ['0', undefined]]);
  });

  it('LineChart marks nowIndex with a pulsing now-dot',()=>{
    const line = components.LineChart({values:[10,20,30,40], label:'24h', labels:['a','b','c','d'], unit:'°F', nowIndex:1, pulseNow:true}) as any;
    const framed = line.type(line.props) as any;
    const html = JSON.stringify(framed);
    expect(html).toMatch(/nova-chart-now/);
    expect(html).toMatch(/nova-chart-now-pulse/);
  });
  it('charts render axis labels by default for TV',()=>{
    const line = components.LineChart({values:[10,20,30], label:'Temps', labels:['Mon','Tue','Wed'], unit:'°F'}) as any;
    expect(line.props.showAxes).toBe(true);
    expect(line.props.xLabels).toEqual(['Mon','Tue','Wed']);
    expect(line.props.unit).toBe('°F');
    const framed = line.type(line.props) as any;
    expect(framed.props.className).toMatch(/nova-chart-axes/);
    expect(JSON.stringify(framed)).toMatch(/Mon/);
    const bar = components.BarChart({values:[1,2,3], label:'Bars'}) as any;
    expect(bar.props.showAxes).toBe(true);
    expect(bar.type(bar.props).props.className).toMatch(/nova-chart-axes/);
    const spark = components.Sparkline({values:[1,2,3], label:'Hours'}) as any;
    expect(spark.type).toBe('svg'); // compact, no ChartFrame
    const sparkAxes = components.Sparkline({values:[1,2,3], label:'Hours', unit:'°C', showAxes:true}) as any;
    expect(sparkAxes.props.showAxes).toBe(true);
    expect(sparkAxes.type(sparkAxes.props).props.className).toMatch(/nova-chart-axes/);
  });
  it('kit Badge/Alert negative tones stay monochrome',()=>{
    expect(css).toMatch(/\.nova-badge\.nova-tone-negative[^}]*#c8c8c8/);
    expect(css).toMatch(/\.nova-alert\.nova-tone-negative[^}]*#c8c8c8/);
    expect(css).not.toMatch(/\.nova-badge\.nova-tone-negative[^}]*#ffaaa3/);
    expect(css).toMatch(/\.nova-text\.nova-tone-negative[^}]*#c8c8c8/);
  });
});
