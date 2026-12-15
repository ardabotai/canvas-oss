import Link from "next/link";
import { CanvasParticles } from "@/components/CanvasParticles";
export default function Setup() {
  return (
    <main className="canvas-home canvas-setup">
      <CanvasParticles />
      <Link href="/" aria-label="canvas home">
        <img
          src="/brand/canvas/logo-light.svg"
          width="150"
          height="39"
          alt="canvas"
        />
      </Link>
      <section>
        <h1>any browser. your screen.</h1>
        <p>
          copy the instructions or send a photo of the qr to an agent with web
          requests or canvas tools. keep this screen open.
        </p>
        <Link className="canvas-setup-open" href="/">
          open a screen ↗
        </Link>
        <h2>need more power?</h2>
        <p>
          canvas runs here first. if it slows down, open ··· → rendering →
          stream from a computer.
        </p>
        <p>
          open the private link in desktop chrome on a computer you trust.
          confirm its code on this screen, then share only the canvas tab.
          include tab audio for sound.
        </p>
        <p className="canvas-note">
          use “return to this screen” to stop sharing. use the host tab for
          video controls or typing. some videos cannot be embedded, even when
          streaming.
        </p>
        <h2>keep it on your home screen.</h2>
        <p>ipad / safari → share → add to home screen.</p>
        <p>android / chrome → menu → install app.</p>
        <p className="canvas-note">
          opens as its own app. no app store needed.
        </p>
        <details>
          <summary>a little more</summary>
          <p>
            keep the screen open and connected. use fullscreen for a display.
          </p>
          <p>disconnect in canvas to revoke access and show a fresh qr.</p>
          <a href="/downloads/canvas-android.apk" download>
            native android receiver ↓
          </a>
          <p className="canvas-note">optional / android 8+ / preview</p>
          <a href="/display/agent">for native display agents ↗</a>
        </details>
      </section>
      <Link href="/">← canvas</Link>
    </main>
  );
}
