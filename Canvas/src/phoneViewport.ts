import type {PhoneSafeArea} from './contracts';

// Physical display insets only. Layout adds the conversation pull-handle spacing separately.
export function applyPhoneSafeArea(insets?:PhoneSafeArea) {
  const root=document.documentElement;
  root.toggleAttribute('data-phone-safe-area',!!insets);
  for(const edge of ['top','right','bottom','left'] as const) {
    const value=insets?.[edge];
    root.style.setProperty(`--nova-safe-${edge}`,`${typeof value==='number'&&Number.isFinite(value)?Math.max(0,Math.min(200,value)):0}px`);
  }
}
