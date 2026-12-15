import Link from "next/link";
import { CanvasParticles } from "@/components/CanvasParticles";

export function CanvasLanding() {
  return (
    <main className="canvas-home canvas-blank">
      <CanvasParticles />
      <section className="canvas-invitation" aria-label="canvas">
        <h1><img src="/brand/canvas/logo-light.svg" alt="canvas" draggable={false} width="170" height="44" /></h1>
        <Link href="/setup" className="canvas-question">what shall we make?</Link>
      </section>
      <footer className="canvas-edge">
        <details><summary>canvas / 001</summary><nav aria-label="more"><a href="/display/agent">for agents</a><a href="/brand/canvas/brand-guide.html">brand files</a></nav></details>
        <span className="canvas-cursor" aria-hidden="true" />
      </footer>
    </main>
  );
}
