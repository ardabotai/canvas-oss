import { useEffect, useState } from 'react';
import type { DataSnapshot, LiveUpdatePolicy, ViewDefinition } from './contracts';

export function livePolicy(definition?: ViewDefinition): LiveUpdatePolicy {
  const policy = definition?.liveUpdate;
  if (policy && (policy.mode === 'poll' || policy.mode === 'stream') && Number.isFinite(policy.intervalSeconds) && policy.intervalSeconds >= .1 && Number.isFinite(policy.staleAfterSeconds) && policy.staleAfterSeconds >= policy.intervalSeconds) return policy;
  switch (definition?.renderer) {
    case 'weather': return { mode: 'poll', intervalSeconds: 60, staleAfterSeconds: 180 };
    case 'search': case 'news': case 'media': return { mode: 'poll', intervalSeconds: 300, staleAfterSeconds: 900 };
    case 'music': return { mode: 'stream', intervalSeconds: 1, staleAfterSeconds: 3 };
    case 'video': case 'web': return { mode: 'stream', intervalSeconds: 30, staleAfterSeconds: 90 };
    case 'timer': return { mode: 'poll', intervalSeconds: 1, staleAfterSeconds: 3 };
    case 'saved': return { mode: 'poll', intervalSeconds: 5, staleAfterSeconds: 15 };
    default: return { mode: 'poll', intervalSeconds: 60, staleAfterSeconds: 180 };
  }
}
export function freshness(data: DataSnapshot, policy: LiveUpdatePolicy, now: number) {
  const age = data.fetchedAt === undefined ? undefined : Math.max(0, now - data.fetchedAt);
  const stale = data.status === 'stale' || data.status === 'error' || data.status === 'unavailable' || (age !== undefined && age >= policy.staleAfterSeconds);
  const ageText = age === undefined ? 'Update time unavailable' : age < 60 ? 'just now' : age < 3600 ? `${Math.floor(age / 60)}m ago` : age < 86400 ? `${Math.floor(age / 3600)}h ago` : `${Math.floor(age / 86400)}d ago`;
  return { age, stale, label: age === undefined ? ageText : `${stale ? 'Cached' : 'Updated'} ${ageText}` };
}
// One browser timer serves clocks and freshness labels; slow panels are not redrawn at the timer's cadence.
const subscriptions = new Map<() => void, { interval: number; due: number }>();
let timer: ReturnType<typeof setTimeout> | undefined;
function schedule() {
  clearTimeout(timer);
  if (!subscriptions.size) { timer = undefined; return; }
  const due = Math.min(...[...subscriptions.values()].map(entry => entry.due));
  timer = setTimeout(() => {
    const now = Date.now();
    for (const [callback, entry] of subscriptions) if (entry.due <= now) { entry.due = now + entry.interval; callback(); }
    schedule();
  }, Math.max(1, due - Date.now()));
}
export function useLiveClock(intervalSeconds: number) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const callback = () => setNow(Date.now() / 1000);
    const interval = Math.max(100, intervalSeconds * 1000);
    subscriptions.set(callback, { interval, due: Date.now() + interval }); schedule();
    const wake = () => callback();
    window.addEventListener('pageshow', wake); document.addEventListener('visibilitychange', wake);
    return () => { subscriptions.delete(callback); schedule(); window.removeEventListener('pageshow', wake); document.removeEventListener('visibilitychange', wake); };
  }, [intervalSeconds]);
  return now;
}
