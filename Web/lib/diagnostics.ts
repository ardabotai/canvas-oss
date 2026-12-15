export type Diagnostic = {
  sequence: number;
  timestamp: number;
  componentID: string;
  version: number;
  level: string;
  message: string;
};
export class Diagnostics {
  private entries: Diagnostic[] = [];
  private sequence = 0;
  add(componentID: string, version: number, level: string, message: string) {
    this.entries.push({
      sequence: ++this.sequence,
      timestamp: Date.now(),
      componentID,
      version,
      level,
      message: message.slice(0, 2000),
    });
    if (this.entries.length > 200) this.entries.shift();
  }
  read(after = 0, componentID?: string) {
    const matches = this.entries.filter(
      (e) =>
        e.sequence > after && (!componentID || e.componentID === componentID),
    );
    const entries = matches.slice(0, 10);
    return {
      entries,
      cursor:
        matches.length > entries.length
          ? entries[entries.length - 1].sequence
          : this.sequence,
      hasMore: matches.length > entries.length,
      truncated:
        this.entries.length > 0 && after < this.entries[0].sequence - 1,
    };
  }
}
// Runs only inside the unprivileged generated-content frame. Never intercept the host console.
export const diagnosticScript = `(() => {
 let count=0; setInterval(()=>{count=0},1000);
 function text(value) { try { if(value instanceof Error) return value.stack || value.message; if(typeof value==='string') return value; return JSON.stringify(value) ?? String(value); } catch { return '[unserializable]'; } }
 function emit(level,args) { if(++count>20)return; const message=args.slice(0,10).map(v=>text(v).slice(0,2000)).join(' ').slice(0,2000); parent.postMessage({nova:true,message:{type:'diagnostic',payload:{level,message}}},'*'); }
 for(const level of ['log','info','warn','error','debug']) { const original=console[level].bind(console); console[level]=(...args)=>{emit(level,args);original(...args)}; }
 addEventListener('error',e=>emit('error',[e.error || e.message || 'Resource failed to load']));
 addEventListener('unhandledrejection',e=>emit('error',[e.reason]));
})();`;
