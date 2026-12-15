import type { ReactNode } from "react";
export default function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return <main style={{height:"100dvh",overflowY:"auto",background:"#080808",color:"#eee",padding:"max(24px, env(safe-area-inset-top)) 24px 48px",lineHeight:1.7}}>
    <article style={{maxWidth:760,margin:"0 auto",overflowWrap:"anywhere"}}>
      <nav aria-label="Legal navigation" style={{display:"flex",gap:24,flexWrap:"wrap"}}><a href="/">Canvas</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav>
      <p>By ArdaBot</p><h1>{title}</h1><p>Effective September 29, 2026</p>{children}
      <hr/><p>Questions? <a href="mailto:support@ardabot.ai">support@ardabot.ai</a></p>
    </article>
  </main>;
}
