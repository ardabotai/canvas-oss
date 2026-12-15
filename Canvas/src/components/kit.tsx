import React, {createContext, useContext, useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode} from 'react';

type Box = {children?: ReactNode; className?: string; style?: CSSProperties};
const cx = (...parts: Array<string | false | undefined | null>) => parts.filter(Boolean).join(' ');
const MONO_SLICES = ['#ffffff', '#c8c8c8', '#999999', '#777777', '#555555', '#333333'];

function finiteSeries(values: number[], limit: number) {
  return values.slice(-limit).filter(Number.isFinite);
}

/** Keep labels/nowIndex aligned after slice+finite filter (Codex MERGE_BLOCKED). */
function alignChartSeries(values: number[], labels: string[] | undefined, nowIndex: number | undefined, limit: number) {
  const start = Math.max(0, values.length - limit);
  const clean: number[] = [];
  const cleanLabels: string[] = [];
  let mappedNow = -1;
  for (let i = start; i < values.length; i++) {
    if (!Number.isFinite(values[i])) continue;
    if (Number.isFinite(nowIndex as number) && i === nowIndex) mappedNow = clean.length;
    clean.push(values[i] as number);
    const raw = labels && labels[i] != null ? String(labels[i]).trim() : '';
    const safe = /^(now|current)$/i.test(raw) ? '' : raw;
    cleanLabels.push(safe || String(clean.length));
  }
  return {clean, labels: cleanLabels, nowIndex: mappedNow};
}
function plotPoints(values: number[], width: number, height: number, pad: number) {
  const low = Math.min.apply(null, values), high = Math.max.apply(null, values), span = high - low;
  return values.map(function (value, index) {
    const x = values.length === 1 ? width / 2 : pad + index * (width - pad * 2) / Math.max(1, values.length - 1);
    const y = span ? height - pad - (value - low) * (height - pad * 2) / span : height / 2;
    return [x, y];
  });
}
function polyline(points: number[][]) {
  return points.map(function (point) { return point[0] + ',' + point[1]; }).join(' ');
}
function areaPath(points: number[][], height: number, pad: number) {
  if (!points.length) return '';
  const last = points[points.length - 1];
  return 'M' + points[0][0] + ' ' + (height - pad) + ' L' + points.map(function (point) { return point[0] + ' ' + point[1]; }).join(' L') + ' L' + last[0] + ' ' + (height - pad) + ' Z';
}

/** TV-readable axis ticks. HTML labels (not SVG text) so preserveAspectRatio=none does not distort them. */
export type ChartAxes = {
  /** X-axis labels aligned to values (day names, hours, …). Truncated/padded to series length. */
  labels?: string[];
  /** Y-axis unit suffix shown on ticks and caption (°C, °F, %, …). */
  unit?: string;
  /** Default true for Line/Bar/Area. Sparkline defaults false unless labels or unit are passed. */
  showAxes?: boolean;
  /** Index of "now" in values for a pulsing now-dot (weather 24h window). X-axis label at this index is left blank — dot only, never a "NOW" tick. */
  nowIndex?: number;
  /** Pulse the now-dot (default true when nowIndex is set). Honors prefers-reduced-motion. */
  pulseNow?: boolean;
  /** Show point value labels every N samples (e.g. 4 ≈ every 4h on hourly weather). Omit/0 = off. */
  valueLabelEvery?: number;
};

function formatTick(value: number) {
  if (!Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 100 || Number.isInteger(value)) return String(Math.round(value));
  return String(Math.round(value * 10) / 10);
}

function yTicks(low: number, high: number, count = 3) {
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [] as number[];
  if (low === high) return [low];
  const ticks: number[] = [];
  for (let i = 0; i < count; i++) {
    ticks.push(high - (i * (high - low)) / Math.max(1, count - 1));
  }
  return ticks;
}

function isNowAxisLabel(text: string) {
  return /^(now|current)$/i.test(text.trim());
}

/** Build X tick labels. When nowIndex is set, that slot stays blank — pulsing now-dot only (no "NOW" axis/bottom label). */
function xLabelsFor(count: number, labels?: string[], nowIndex?: number) {
  if (count <= 0) return [] as string[];
  const blankNow = (index: number, text: string) => {
    if (Number.isFinite(nowIndex as number) && index === nowIndex) return '';
    if (isNowAxisLabel(text)) return '';
    return text;
  };
  if (labels && labels.length) {
    // Sparse ticks for dense series (e.g. 24h weather): ends + a few midpoints, never a NOW word.
    if (count > 8) {
      const idxs = [0, Math.floor((count - 1) / 3), Math.floor((2 * (count - 1)) / 3), count - 1];
      const unique = Array.from(new Set(idxs));
      return unique.map((index) => {
        const raw = labels[index];
        const text = typeof raw === 'string' && raw.trim() ? raw.trim() : String(index + 1);
        return blankNow(index, text);
      });
    }
    return Array.from({length: count}, (_, i) => {
      const raw = labels[i];
      const text = typeof raw === 'string' && raw.trim() ? raw.trim() : String(i + 1);
      return blankNow(i, text);
    });
  }
  if (count === 1) return [blankNow(0, '1')];
  if (count === 2) return [blankNow(0, '1'), blankNow(1, String(count))];
  const mid = Math.ceil(count / 2);
  return [blankNow(0, '1'), blankNow(mid - 1, String(mid)), blankNow(count - 1, String(count))];
}

function ChartFrame({
  label, unit, showAxes, yLow, yHigh, captionValue, xLabels, className, style, roleLabel, children,
}: {
  label: string; unit?: string; showAxes: boolean; yLow: number; yHigh: number; captionValue: number; xLabels: string[];
  className?: string; style?: CSSProperties; roleLabel: string; children: ReactNode;
}) {
  const ticks = showAxes ? yTicks(yLow, yHigh) : [];
  const suffix = unit || '';
  return <figure className={cx('nova-chart', showAxes && 'nova-chart-axes', className)} style={style} role="img" aria-label={roleLabel}>
    <div className="nova-chart-body">
      {showAxes ? <div className="nova-chart-y" aria-hidden="true">{ticks.map((tick, index) => <span key={index}>{formatTick(tick)}{suffix}</span>)}</div> : null}
      <div className="nova-chart-plot">{children}</div>
    </div>
    {showAxes ? <div className="nova-chart-x" aria-hidden="true">{xLabels.map((text, index) => <span key={index}>{text}</span>)}</div> : null}
    <figcaption>{label} · {formatTick(captionValue)}{suffix}</figcaption>
  </figure>;
}


/** Live observations. Prefer reading the data/state props in render — same-source updates reuse the compiled module. These hooks also follow nova:data / nova:state. */
export function useLiveData(data?: Record<string, unknown>) {
  const [live, setLive] = useState(data || {});
  useEffect(() => { setLive(data || {}); }, [data]);
  useEffect(() => {
    const onData = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail && typeof detail === 'object') setLive(detail);
    };
    window.addEventListener('nova:data', onData);
    return () => window.removeEventListener('nova:data', onData);
  }, []);
  return live;
}
export function useLiveState(state?: Record<string, unknown>) {
  const [live, setLive] = useState(state || {});
  useEffect(() => { setLive(state || {}); }, [state]);
  useEffect(() => {
    const onState = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail && typeof detail === 'object') setLive(detail);
    };
    window.addEventListener('nova:state', onState);
    return () => window.removeEventListener('nova:state', onState);
  }, []);
  return live;
}

/** Typography */
export function Text({children, className, style, tone = 'default', size = 'md'}: Box & {tone?: 'default' | 'muted' | 'positive' | 'negative'; size?: 'sm' | 'md' | 'lg'}) {
  return <p className={cx('nova-text', 'nova-text-' + size, tone !== 'default' && 'nova-tone-' + tone, className)} style={style}>{children}</p>;
}
export function Caption({children, className, style}: Box) {
  return <small className={cx('nova-caption', className)} style={style}>{children}</small>;
}
export function Code({children, className, style}: Box) {
  return <code className={cx('nova-code', className)} style={style}>{children}</code>;
}
export function Blockquote({children, className, style}: Box) {
  return <blockquote className={cx('nova-quote', className)} style={style}>{children}</blockquote>;
}
export function Kbd({children, className, style}: Box) {
  return <kbd className={cx('nova-kbd', className)} style={style}>{children}</kbd>;
}
export function List({children, className, style}: Box) {
  return <ul className={cx('nova-list', className)} style={style}>{children}</ul>;
}
export function ListItem({children, className, style}: Box) {
  return <li className={cx('nova-list-item', className)} style={style}>{children}</li>;
}

/** Card */
export function Card({children, className, style}: Box) {
  return <section className={cx('nova-card', className)} style={style}>{children}</section>;
}
export function CardHeader({children, className, style}: Box) {
  return <header className={cx('nova-card-header', className)} style={style}>{children}</header>;
}
export function CardTitle({children, className, style}: Box) {
  return <h2 className={cx('nova-card-title', className)} style={style}>{children}</h2>;
}
export function CardDescription({children, className, style}: Box) {
  return <p className={cx('nova-card-description', className)} style={style}>{children}</p>;
}
export function CardContent({children, className, style}: Box) {
  return <div className={cx('nova-card-content', className)} style={style}>{children}</div>;
}
export function CardFooter({children, className, style}: Box) {
  return <footer className={cx('nova-card-footer', className)} style={style}>{children}</footer>;
}

/** Layout */
export function Separator({orientation = 'horizontal', className, style}: {orientation?: 'horizontal' | 'vertical'; className?: string; style?: CSSProperties}) {
  return <hr className={cx('nova-separator', 'nova-separator-' + orientation, className)} style={style} />;
}
export function AspectRatio({ratio = 16 / 9, children, className, style}: Box & {ratio?: number}) {
  return <div className={cx('nova-aspect', className)} style={{paddingBottom: (100 / ratio) + '%', ...style}}><div className="nova-aspect-inner">{children}</div></div>;
}
export function ScrollArea({children, className, style}: Box) {
  return <div className={cx('nova-scroll', className)} style={style}>{children}</div>;
}
export function Sidebar({children, className, style}: Box) {
  return <aside className={cx('nova-sidebar', className)} style={style}>{children}</aside>;
}
export function SidebarHeader({children, className, style}: Box) {
  return <header className={cx('nova-sidebar-header', className)} style={style}>{children}</header>;
}
export function SidebarContent({children, className, style}: Box) {
  return <div className={cx('nova-sidebar-content', className)} style={style}>{children}</div>;
}
export function SidebarFooter({children, className, style}: Box) {
  return <footer className={cx('nova-sidebar-footer', className)} style={style}>{children}</footer>;
}
export function Split({children, className, style}: Box) {
  return <div className={cx('nova-split', className)} style={style}>{children}</div>;
}

/** Status chips */
export function Badge({children, className, style, tone = 'neutral'}: Box & {tone?: 'neutral' | 'positive' | 'negative'}) {
  return <span className={cx('nova-badge', 'nova-tone-' + tone, className)} style={style}>{children}</span>;
}
export function Avatar({children, className, style, label}: Box & {label?: string}) {
  return <span className={cx('nova-avatar', className)} style={style} role="img" aria-label={label}>{children}</span>;
}
export function AvatarImage({src, alt = ''}: {src?: string; alt?: string}) {
  if (!src) return null;
  return <img className="nova-avatar-image" src={src} alt={alt} />;
}
export function AvatarFallback({children, className, style}: Box) {
  return <span className={cx('nova-avatar-fallback', className)} style={style}>{children}</span>;
}

/** Form / display controls */
export function Label({children, htmlFor, className, style}: Box & {htmlFor?: string}) {
  return <label className={cx('nova-label', className)} style={style} htmlFor={htmlFor}>{children}</label>;
}
export function Input({label, value, onChange, type = 'text', placeholder, disabled, className, style, name}: {
  label?: string; value?: string | number; onChange?: (value: string) => void; type?: string; placeholder?: string; disabled?: boolean; name?: string;
} & Box) {
  return <label className={cx('nova-field', className)} style={style}>{label && <span className="nova-label">{label}</span>}
    <input className="nova-input" name={name} type={type} value={value ?? ''} placeholder={placeholder} disabled={disabled} onChange={event => onChange?.(event.currentTarget.value)} />
  </label>;
}
export function InputGroup({children, className, style}: Box) {
  return <div className={cx('nova-input-group', className)} style={style}>{children}</div>;
}
export function Textarea({label, value, onChange, placeholder, disabled, rows = 3, className, style}: {
  label?: string; value?: string; onChange?: (value: string) => void; placeholder?: string; disabled?: boolean; rows?: number;
} & Box) {
  return <label className={cx('nova-field', className)} style={style}>{label && <span className="nova-label">{label}</span>}
    <textarea className="nova-textarea" rows={rows} value={value ?? ''} placeholder={placeholder} disabled={disabled} onChange={event => onChange?.(event.currentTarget.value)} />
  </label>;
}
export function Checkbox({label, checked = false, onChange, disabled, className, style}: {label: string; checked?: boolean; onChange?: (checked: boolean) => void; disabled?: boolean} & Box) {
  return <label className={cx('nova-check', className)} style={style}>
    <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange?.(event.currentTarget.checked)} />
    <span>{label}</span>
  </label>;
}
export function Switch({label, checked = false, onChange, disabled, className, style}: {label: string; checked?: boolean; onChange?: (checked: boolean) => void; disabled?: boolean} & Box) {
  return <label className={cx('nova-switch', className)} style={style}>
    <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange?.(event.currentTarget.checked)} />
    <span>{label}</span>
  </label>;
}
const RadioCtx = createContext<{value: string; set: (value: string) => void; name: string; disabled?: boolean}>({value: '', set() {}, name: 'nova-radio'});
export function RadioGroup({label, value, onChange, name, disabled, children, className, style}: Box & {label?: string; value: string; onChange?: (value: string) => void; name?: string; disabled?: boolean}) {
  const autoName = useId();
  const groupName = name || autoName;
  return <div className={cx('nova-radios', className)} style={style} role="radiogroup" aria-label={label}>
    {label && <span className="nova-label">{label}</span>}
    <RadioCtx.Provider value={{value, set: next => onChange?.(next), name: groupName, disabled}}>{children}</RadioCtx.Provider>
  </div>;
}
export function Radio({value, children, className, style}: Box & {value: string}) {
  const group = useContext(RadioCtx);
  return <label className={cx('nova-check', className)} style={style}>
    <input type="radio" name={group.name} value={value} checked={group.value === value} disabled={group.disabled} onChange={() => group.set(value)} />
    <span>{children ?? value}</span>
  </label>;
}
export function Select({label, value, onChange, options, disabled, children, className, style}: Box & {
  label?: string; value?: string; onChange?: (value: string) => void; options?: {value: string; label: string}[]; disabled?: boolean;
}) {
  return <label className={cx('nova-field', className)} style={style}>{label && <span className="nova-label">{label}</span>}
    <select className="nova-select" value={value} disabled={disabled} onChange={event => onChange?.(event.currentTarget.value)}>
      {options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      {children}
    </select>
  </label>;
}
export const NativeSelect = Select;
export function Progress({value = 0, max = 100, label, className, style}: {value?: number; max?: number; label?: string} & Box) {
  const limit = Number.isFinite(max) && max > 0 ? max : 100;
  const ratio = Math.min(1, Math.max(0, (Number(value) || 0) / limit));
  return <div className={cx('nova-meter', className)} style={style} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={ratio * limit}>
    {label && <span className="nova-label">{label}</span>}
    <div className="nova-meter-track"><div className="nova-meter-fill" style={{width: ratio * 100 + '%'}} /></div>
  </div>;
}
export function Field({children, className, style}: Box) {
  return <div className={cx('nova-field-group', className)} style={style}>{children}</div>;
}
export function FieldLabel({children, className, style}: Box) {
  return <span className={cx('nova-label', className)} style={style}>{children}</span>;
}
export function FieldHint({children, className, style, tone = 'neutral'}: Box & {tone?: 'neutral' | 'positive' | 'negative'}) {
  return <small className={cx('nova-field-hint', 'nova-tone-' + tone, className)} style={style}>{children}</small>;
}

/** Actions */
export function ButtonGroup({children, className, style}: Box) {
  return <div className={cx('nova-button-group', className)} style={style} role="group">{children}</div>;
}
export function Toggle({pressed = false, onPressedChange, children, disabled, className, style, label}: Box & {pressed?: boolean; onPressedChange?: (pressed: boolean) => void; disabled?: boolean; label?: string}) {
  return <button type="button" className={cx('nova-toggle', pressed && 'nova-toggle-on', className)} style={style} aria-pressed={pressed} aria-label={label} disabled={disabled} onClick={() => onPressedChange?.(!pressed)}>{children}</button>;
}
const ToggleGroupCtx = createContext<{value: string; set: (value: string) => void; disabled?: boolean}>({value: '', set() {}});
export function ToggleGroup({value, onChange, children, disabled, className, style, label}: Box & {value: string; onChange?: (value: string) => void; disabled?: boolean; label?: string}) {
  return <div className={cx('nova-toggle-group', className)} style={style} role="group" aria-label={label}>
    <ToggleGroupCtx.Provider value={{value, set: next => onChange?.(next), disabled}}>{children}</ToggleGroupCtx.Provider>
  </div>;
}
export function ToggleGroupItem({value, children, className, style}: Box & {value: string}) {
  const group = useContext(ToggleGroupCtx);
  return <button type="button" className={cx('nova-toggle', group.value === value && 'nova-toggle-on', className)} style={style} aria-pressed={group.value === value} disabled={group.disabled} onClick={() => group.set(value)}>{children}</button>;
}

/** Feedback */
export function Alert({children, className, style, tone = 'neutral'}: Box & {tone?: 'neutral' | 'positive' | 'negative'}) {
  return <div className={cx('nova-alert', 'nova-tone-' + tone, className)} style={style} role="alert">{children}</div>;
}
export function AlertTitle({children, className, style}: Box) {
  return <strong className={cx('nova-alert-title', className)} style={style}>{children}</strong>;
}
export function AlertDescription({children, className, style}: Box) {
  return <p className={cx('nova-alert-copy', className)} style={style}>{children}</p>;
}
export function Toast({children, className, style, tone = 'neutral'}: Box & {tone?: 'neutral' | 'positive' | 'negative'}) {
  return <div className={cx('nova-toast', 'nova-tone-' + tone, className)} style={style} role="status">{children}</div>;
}
export function Skeleton({className, style, label = 'Loading'}: {className?: string; style?: CSSProperties; label?: string}) {
  return <div className={cx('nova-skeleton', className)} style={style} aria-busy="true" aria-label={label} />;
}
export function Spinner({label = 'Loading…', className, style}: {label?: string} & Box) {
  return <div className={cx('nova-spinner', className)} style={style} role="status">{label}</div>;
}

/** Table */
export function Table({children, className, style}: Box) {
  return <div className={cx('nova-table-wrap', className)} style={style}><table className="nova-table">{children}</table></div>;
}
export function TableHeader({children, className, style}: Box) {
  return <thead className={className} style={style}>{children}</thead>;
}
export function TableBody({children, className, style}: Box) {
  return <tbody className={className} style={style}>{children}</tbody>;
}
export function TableRow({children, className, style}: Box) {
  return <tr className={className} style={style}>{children}</tr>;
}
export function TableHead({children, className, style}: Box) {
  return <th className={className} style={style}>{children}</th>;
}
export function TableCell({children, className, style}: Box) {
  return <td className={className} style={style}>{children}</td>;
}
export function TableCaption({children, className, style}: Box) {
  return <caption className={cx('nova-caption', className)} style={style}>{children}</caption>;
}

/** Tabs */
const TabsCtx = createContext<{value: string; set: (value: string) => void}>({value: '', set() {}});
export function Tabs({defaultValue = '', value, onValueChange, children, className, style}: Box & {defaultValue?: string; value?: string; onValueChange?: (value: string) => void}) {
  const [inner, setInner] = useState(defaultValue);
  const current = value ?? inner;
  return <div className={cx('nova-tabs', className)} style={style}>
    <TabsCtx.Provider value={{value: current, set: next => { if (value === undefined) setInner(next); onValueChange?.(next); }}}>{children}</TabsCtx.Provider>
  </div>;
}
export function TabsList({children, className, style}: Box) {
  return <div className={cx('nova-tabs-list', className)} style={style} role="tablist">{children}</div>;
}
export function TabsTrigger({value, children, className, style}: Box & {value: string}) {
  const tabs = useContext(TabsCtx);
  const selected = tabs.value === value;
  return <button type="button" className={cx('nova-tab', selected && 'nova-tab-on', className)} style={style} role="tab" aria-selected={selected} onClick={() => tabs.set(value)}>{children}</button>;
}
export function TabsContent({value, children, className, style}: Box & {value: string}) {
  const tabs = useContext(TabsCtx);
  if (tabs.value !== value) return null;
  return <div className={cx('nova-tab-panel', className)} style={style} role="tabpanel">{children}</div>;
}

/** Accordion — native details/summary for Chrome 90 / TV remote. */
export function Accordion({children, className, style}: Box) {
  return <div className={cx('nova-accordion', className)} style={style}>{children}</div>;
}
export function AccordionItem({children, className, style}: Box) {
  return <details className={cx('nova-accordion-item', className)} style={style}>{children}</details>;
}
export function AccordionTrigger({children, className, style}: Box) {
  return <summary className={cx('nova-accordion-trigger', className)} style={style}>{children}</summary>;
}
export function AccordionContent({children, className, style}: Box) {
  return <div className={cx('nova-accordion-content', className)} style={style}>{children}</div>;
}

/** Breadcrumb / menus */
export function Breadcrumb({children, className, style}: Box) {
  return <nav className={cx('nova-breadcrumb', className)} style={style} aria-label="Breadcrumb">{children}</nav>;
}
export function BreadcrumbList({children, className, style}: Box) {
  return <ol className={cx('nova-breadcrumb-list', className)} style={style}>{children}</ol>;
}
export function BreadcrumbItem({children, className, style}: Box) {
  return <li className={cx('nova-breadcrumb-item', className)} style={style}>{children}</li>;
}
export function BreadcrumbPage({children, className, style}: Box) {
  return <span className={cx('nova-breadcrumb-page', className)} style={style} aria-current="page">{children}</span>;
}
export function BreadcrumbSeparator({children = '/', className, style}: Box) {
  return <span className={cx('nova-breadcrumb-sep', className)} style={style} aria-hidden="true">{children}</span>;
}
export function Menubar({children, className, style, label}: Box & {label?: string}) {
  return <div className={cx('nova-menubar', className)} style={style} role="menubar" aria-label={label}>{children}</div>;
}
export function MenubarItem({children, onPress, className, style}: Box & {onPress?: () => void}) {
  return <button type="button" className={cx('nova-menubar-item', className)} style={style} role="menuitem" onClick={onPress}>{children}</button>;
}
export function NavigationMenu({children, className, style, label}: Box & {label?: string}) {
  return <nav className={cx('nova-nav', className)} style={style} aria-label={label}>{children}</nav>;
}
export function Pagination({page, pages, onChange, className, style}: {page: number; pages: number; onChange?: (page: number) => void} & Box) {
  const last = Math.max(1, pages);
  const current = Math.min(last, Math.max(1, page));
  return <div className={cx('nova-pagination', className)} style={style} role="navigation" aria-label="Pagination">
    <button type="button" className="nova-button nova-button-ghost" disabled={current <= 1} onClick={() => onChange?.(current - 1)}>Previous</button>
    <span className="nova-caption">{current} / {last}</span>
    <button type="button" className="nova-button nova-button-ghost" disabled={current >= last} onClick={() => onChange?.(current + 1)}>Next</button>
  </div>;
}

/** Overlays — visible panels, not hover popovers. TV remote can focus these. */
export function Dialog({open = true, children, className, style}: Box & {open?: boolean}) {
  if (!open) return null;
  return <div className={cx('nova-overlay', className)} style={style}>{children}</div>;
}
export function DialogContent({children, className, style}: Box) {
  return <div className={cx('nova-dialog', className)} style={style} role="dialog">{children}</div>;
}
export function DialogHeader({children, className, style}: Box) {
  return <header className={cx('nova-dialog-header', className)} style={style}>{children}</header>;
}
export function DialogTitle({children, className, style}: Box) {
  return <h2 className={cx('nova-card-title', className)} style={style}>{children}</h2>;
}
export function DialogDescription({children, className, style}: Box) {
  return <p className={cx('nova-card-description', className)} style={style}>{children}</p>;
}
export function DialogFooter({children, className, style}: Box) {
  return <footer className={cx('nova-card-footer', className)} style={style}>{children}</footer>;
}
export function Sheet({open = true, children, className, style, side = 'right'}: Box & {open?: boolean; side?: 'left' | 'right'}) {
  if (!open) return null;
  return <div className={cx('nova-overlay', 'nova-overlay-flush', side === 'left' && 'nova-overlay-flush-left', className)} style={style}><div className={'nova-sheet nova-sheet-' + side} role="dialog">{children}</div></div>;
}
export function Drawer({open = true, children, className, style}: Box & {open?: boolean}) {
  if (!open) return null;
  return <div className={cx('nova-overlay', 'nova-overlay-flush', className)} style={style}><div className="nova-drawer" role="dialog">{children}</div></div>;
}
export function Popover({children, className, style}: Box) {
  return <div className={cx('nova-popover', className)} style={style}>{children}</div>;
}
export function Tooltip({label, children, className, style}: Box & {label: string}) {
  return <span className={cx('nova-tooltip', className)} style={style}><span>{children}</span><small>{label}</small></span>;
}
export function HoverCard({children, className, style}: Box) {
  return <div className={cx('nova-hovercard', className)} style={style}>{children}</div>;
}

/** Date / media / lists */
export function Calendar({value, onChange, className, style}: {value?: string; onChange?: (iso: string) => void} & Box) {
  const selected = value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
  const base = selected ? new Date(selected + 'T00:00:00') : new Date();
  const year = base.getFullYear();
  const month = base.getMonth();
  const first = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const cells = Array.from({length: first + days}, (_, index) => index < first ? 0 : index - first + 1);
  const iso = (day: number) => year + '-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
  const label = base.toLocaleString('en', {month: 'long', year: 'numeric'});
  return <div className={cx('nova-calendar', className)} style={style} role="group" aria-label={label}>
    <div className="nova-label">{label}</div>
    <div className="nova-calendar-grid">
      {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((day, index) => <span key={day + index} className="nova-calendar-dow">{day}</span>)}
      {cells.map((day, index) => day ? <button key={index} type="button" className={cx('nova-calendar-day', selected === iso(day) && 'nova-calendar-on')} onClick={() => onChange?.(iso(day))}>{day}</button> : <span key={index} />)}
    </div>
  </div>;
}
export function Carousel({children, className, style}: Box) {
  const slides = React.Children.toArray(children);
  const [index, setIndex] = useState(0);
  const current = slides.length ? index % slides.length : 0;
  return <div className={cx('nova-carousel', className)} style={style}>
    <div className="nova-carousel-stage">{slides[current]}</div>
    {slides.length > 1 && <div className="nova-carousel-nav">
      <button type="button" className="nova-button nova-button-ghost" onClick={() => setIndex((current + slides.length - 1) % slides.length)}>Previous</button>
      <span className="nova-caption">{current + 1} / {slides.length}</span>
      <button type="button" className="nova-button nova-button-ghost" onClick={() => setIndex((current + 1) % slides.length)}>Next</button>
    </div>}
  </div>;
}
export function CarouselSlide({children, className, style}: Box) {
  return <div className={cx('nova-carousel-slide', className)} style={style}>{children}</div>;
}
export function BarChart({values, label, labels, unit, showAxes = true, className, style}: {values: number[]; label: string} & ChartAxes & Box) {
  const aligned = alignChartSeries(values, labels, undefined, 32);
  const clean = aligned.clean;
  if (!clean.length) return <div className={cx('nova-empty', className)} style={style}><h2>No data yet</h2><p>{label}</p></div>;
  const low = Math.min.apply(null, clean.concat([0]));
  const high = Math.max.apply(null, clean.concat([0]));
  const span = high - low || 1;
  const zeroY = 76 - ((0 - low) / span) * 72;
  const axes = showAxes !== false;
  const xs = axes ? xLabelsFor(clean.length, aligned.labels) : [];
  return <ChartFrame label={label} unit={unit} showAxes={axes} yLow={low} yHigh={high} captionValue={clean[clean.length - 1]} xLabels={xs} className={cx('nova-barchart', className)} style={style} roleLabel={label}>
    <svg viewBox={'0 0 ' + Math.max(32, clean.length * 12) + ' 80'} preserveAspectRatio="none" aria-hidden="true">
      {clean.map((value, index) => {
        const y = 76 - ((value - low) / span) * 72;
        const top = Math.min(y, zeroY);
        const height = Math.max(1, Math.abs(y - zeroY));
        return <rect key={index} x={index * 12 + 2} y={top} width="8" height={height} fill="currentColor" />;
      })}
    </svg>
  </ChartFrame>;
}
export function Sparkline({values, label, labels, unit, showAxes, className, style}: {values: number[]; label: string} & ChartAxes & Box) {
  const clean = finiteSeries(values, 64);
  const axes = showAxes === true || (showAxes !== false && (!!(labels && labels.length) || !!unit));
  if (!clean.length) return <span className={cx('nova-sparkline', className)} style={style} aria-label={label} />;
  const points = plotPoints(clean, 120, 28, 2);
  const low = Math.min.apply(null, clean), high = Math.max.apply(null, clean);
  if (!axes) {
    return <svg className={cx('nova-sparkline', className)} style={style} viewBox="0 0 120 28" preserveAspectRatio="none" role="img" aria-label={label}>
      <polyline points={polyline(points)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="miter" strokeLinecap="square" vectorEffect="non-scaling-stroke" />
    </svg>;
  }
  const xs = xLabelsFor(clean.length, labels);
  return <ChartFrame label={label} unit={unit} showAxes={true} yLow={low} yHigh={high} captionValue={clean[clean.length - 1]} xLabels={xs} className={cx('nova-sparkline-chart', className)} style={style} roleLabel={label}>
    <svg viewBox="0 0 120 28" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={polyline(points)} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="miter" strokeLinecap="square" vectorEffect="non-scaling-stroke" />
    </svg>
  </ChartFrame>;
}
export function AreaChart({values, label, labels, unit, showAxes = true, className, style}: {values: number[]; label: string} & ChartAxes & Box) {
  const aligned = alignChartSeries(values, labels, undefined, 128);
  const clean = aligned.clean;
  if (!clean.length) return <div className={cx('nova-empty', className)} style={style}><h2>No data yet</h2><p>{label}</p></div>;
  const points = plotPoints(clean, 320, 140, 8);
  const low = Math.min.apply(null, clean), high = Math.max.apply(null, clean);
  const axes = showAxes !== false;
  const xs = axes ? xLabelsFor(clean.length, aligned.labels) : [];
  return <ChartFrame label={label} unit={unit} showAxes={axes} yLow={low} yHigh={high} captionValue={clean[clean.length - 1]} xLabels={xs} className={cx('nova-areachart', className)} style={style} roleLabel={label}>
    <svg viewBox="0 0 320 140" preserveAspectRatio="none" aria-hidden="true">
      <path d={areaPath(points, 140, 8)} fill="currentColor" opacity="0.22" />
      <polyline points={polyline(points)} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="miter" strokeLinecap="square" vectorEffect="non-scaling-stroke" />
    </svg>
  </ChartFrame>;
}
// SVG y (of 140) above which a value label would leave the plot when drawn
// above its point (label height + 18px offset on a ~150px TV chart).
const VALUE_LABEL_FLIP_Y = 48;
export function LineChart({values, label, labels, unit, showAxes = true, nowIndex, pulseNow, valueLabelEvery, color = 'var(--mint)', className, style}: {values: number[]; label: string; color?: string} & ChartAxes & Box) {
  const aligned = alignChartSeries(values, labels, nowIndex, 128);
  const clean = aligned.clean;
  if (!clean.length) return <div className={cx('nova-empty', className)} style={style}><h2>No data yet</h2><p>{label}</p></div>;
  const low = Math.min.apply(null, clean), high = Math.max.apply(null, clean), span = high - low;
  const points = clean.map(function (value, index) {
    const x = clean.length === 1 ? 160 : 8 + index * 304 / Math.max(1, clean.length - 1);
    const y = span ? 132 - (value - low) * 124 / span : 70;
    return [x, y];
  });
  const axes = showAxes !== false;
  const mappedNow = aligned.nowIndex;
  const hasNow = mappedNow >= 0 && mappedNow < clean.length;
  const xs = axes ? xLabelsFor(clean.length, aligned.labels, hasNow ? mappedNow : undefined) : [];
  const nowPoint = hasNow ? points[mappedNow] : null;
  const pulse = pulseNow !== false && hasNow;
  const caption = hasNow ? clean[mappedNow] : clean[clean.length - 1];
  const step = Number.isFinite(valueLabelEvery as number) && (valueLabelEvery as number) > 0 ? Math.floor(valueLabelEvery as number) : 0;
  const valueLabels = step > 0 ? points.map(function (point, index) {
    const isEnd = index === 0 || index === clean.length - 1;
    if (!isEnd && index % step !== 0) return null;
    // Labels sit above their point; near the plot top that would push them
    // outside the clipped chart frame (invisible on TV), so flip below.
    const below = point[1] < VALUE_LABEL_FLIP_Y;
    return {key: index, left: (point[0] / 320) * 100, top: (Math.max(4, point[1] - (below ? 0 : 12)) / 140) * 100, below, text: formatTick(clean[index])};
  }).filter(Boolean) as {key: number; left: number; top: number; below: boolean; text: string}[] : [];
  return <ChartFrame label={label} unit={unit} showAxes={axes} yLow={low} yHigh={high} captionValue={caption} xLabels={xs} className={cx('nova-linechart', className)} style={style} roleLabel={label}>
    <svg viewBox="0 0 320 140" preserveAspectRatio="none" aria-hidden="true">
      <path d="M8 132H312" stroke="currentColor" opacity=".15" fill="none" />
      {clean.length === 1
        ? <circle cx="160" cy="70" r="3" fill={color} />
        : <polyline points={polyline(points)} stroke={color} strokeWidth="2.5" fill="none" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
      {nowPoint ? <circle className={cx('nova-chart-now', pulse && 'nova-chart-now-pulse')} cx={nowPoint[0]} cy={nowPoint[1]} r="4.5" fill={color} stroke="var(--bg)" strokeWidth="1.5" /> : null}
    </svg>
    {valueLabels.length ? <div className="nova-chart-value-labels" aria-hidden="true">{valueLabels.map(function (item) {
      return <span key={item.key} className={item.below ? 'nova-chart-value-below' : undefined} style={{left: item.left + '%', top: item.top + '%'}}>{item.text}</span>;
    })}</div> : null}
  </ChartFrame>;
}
export function PieChart({slices, label, className, style}: {slices: {label: string; value: number}[]; label: string} & Box) {
  const clean = slices.filter(function (slice) { return Number.isFinite(slice.value) && slice.value > 0; }).slice(0, 8);
  const total = clean.reduce(function (sum, slice) { return sum + slice.value; }, 0);
  if (!total) return <div className={cx('nova-empty', className)} style={style}><h2>No data yet</h2><p>{label}</p></div>;
  if (clean.length === 1) {
    return <figure className={cx('nova-chart', 'nova-piechart', className)} style={style} role="img" aria-label={label}>
      <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill={MONO_SLICES[0]} stroke="var(--bg)" strokeWidth="0.6" /></svg>
      <figcaption>{label} · {clean[0].label}</figcaption>
    </figure>;
  }
  let angle = -Math.PI / 2;
  const arcs = clean.map(function (slice, index) {
    const sweep = (slice.value / total) * Math.PI * 2;
    const start = angle;
    angle += sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const x1 = 50 + Math.cos(start) * 40, y1 = 50 + Math.sin(start) * 40;
    const x2 = 50 + Math.cos(angle) * 40, y2 = 50 + Math.sin(angle) * 40;
    return {d: 'M50 50 L' + x1 + ' ' + y1 + ' A40 40 0 ' + large + ' 1 ' + x2 + ' ' + y2 + ' Z', fill: MONO_SLICES[index % MONO_SLICES.length], name: slice.label};
  });
  return <figure className={cx('nova-chart', 'nova-piechart', className)} style={style} role="img" aria-label={label}>
    <svg viewBox="0 0 100 100">{arcs.map(function (arc, index) { return <path key={index} d={arc.d} fill={arc.fill} stroke="var(--bg)" strokeWidth="0.6" />; })}</svg>
    <figcaption>{label} · {clean.map(function (slice) { return slice.label; }).join(' · ')}</figcaption>
  </figure>;
}

const CommandCtx = createContext<{query: string; setQuery: (value: string) => void}>({query: '', setQuery() {}});
export function Command({children, className, style}: Box) {
  const [query, setQuery] = useState('');
  return <div className={cx('nova-command', className)} style={style}>
    <CommandCtx.Provider value={{query, setQuery}}>{children}</CommandCtx.Provider>
  </div>;
}
export function CommandInput({placeholder = 'Filter', className, style}: {placeholder?: string} & Box) {
  const command = useContext(CommandCtx);
  return <input className={cx('nova-input', className)} style={style} value={command.query} placeholder={placeholder} onChange={event => command.setQuery(event.currentTarget.value)} />;
}
export function CommandList({children, className, style}: Box) {
  return <div className={cx('nova-command-list', className)} style={style} role="listbox">{children}</div>;
}
export function CommandItem({value, children, onSelect, className, style}: Box & {value: string; onSelect?: (value: string) => void}) {
  const command = useContext(CommandCtx);
  if (command.query && value.toLowerCase().indexOf(command.query.toLowerCase()) < 0) return null;
  return <button type="button" className={cx('nova-command-item', className)} style={style} role="option" onClick={() => onSelect?.(value)}>{children ?? value}</button>;
}
export function CommandEmpty({children, className, style}: Box) {
  return <div className={cx('nova-command-empty', className)} style={style}>{children}</div>;
}
export function Combobox({label, value, onChange, options, className, style}: {
  label?: string; value?: string; onChange?: (value: string) => void; options: {value: string; label: string}[];
} & Box) {
  const selected = options.find(option => option.value === value);
  const [query, setQuery] = useState(selected?.label || '');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setQuery(selected?.label || '');
  }, [value, selected?.label, editing]);
  const filter = editing ? query : '';
  const matches = useMemo(() => options.filter(option => !filter || option.label.toLowerCase().indexOf(filter.toLowerCase()) >= 0), [options, filter]);
  const display = editing ? query : (selected?.label || query || '');
  return <div className={cx('nova-combobox', className)} style={style}>
    {label && <span className="nova-label">{label}</span>}
    <input className="nova-input" value={display} onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} onChange={event => { setEditing(true); setQuery(event.currentTarget.value); }} />
    <div className="nova-command-list" role="listbox">
      {matches.map(option => <button key={option.value} type="button" className={cx('nova-command-item', option.value === value && 'nova-toggle-on')} onMouseDown={event => event.preventDefault()} onClick={() => { onChange?.(option.value); setQuery(option.label); setEditing(false); }}>{option.label}</button>)}
    </div>
  </div>;
}
export function Item({title, detail, children, className, style}: Box & {title: string; detail?: string}) {
  return <div className={cx('nova-item', className)} style={style}>
    <div><strong>{title}</strong>{detail && <small>{detail}</small>}</div>
    {children}
  </div>;
}
