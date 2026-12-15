import type { Metadata } from "next";
import styles from "./support.module.css";

export const metadata: Metadata = {
  title: "Canvas Cast support | Canvas by ArdaBot",
  description:
    "Setup, troubleshooting, screen management and contact help for Canvas Cast.",
  alternates: { canonical: "/support" },
  openGraph: { title: "Canvas Cast support", url: "/support" },
};

export default function SupportPage() {
  return (
    <main className={styles.page}>
      <article className={styles.content}>
        <nav className={styles.navigation} aria-label="Site navigation">
          <a href="/">Canvas</a>
          <a href="/privacy">Privacy</a>
          <a href="/terms">Terms</a>
        </nav>
        <header>
          <p>By ArdaBot</p>
          <h1>Canvas Cast support</h1>
          <p>
            Canvas Cast lets your AI assistant show content on a Google Cast
            display on your home network.
          </p>
        </header>
        <nav className={styles.navigation} aria-label="Support sections">
          <a href="#setup">Getting started</a>
          <a href="#troubleshooting">Troubleshooting</a>
          <a href="#manage">Manage screens</a>
          <a href="#privacy">Data and privacy</a>
          <a href="#contact">Contact</a>
        </nav>

        <section id="setup" aria-labelledby="setup-heading">
          <h2 id="setup-heading">Getting started</h2>
          <ol>
            <li>
              Use a compatible Google Cast display and a computer on the same
              reachable local network, with internet access to Canvas.
            </li>
            <li>
              In a Claude or ChatGPT client that supports this MCP connection,
              add Canvas Cast using the hosted address:{" "}
              <a href="https://canvas.ardabot.ai/mcp">
                https://canvas.ardabot.ai/mcp
              </a>{" "}
              (Streamable HTTP). The hosted connector can control an
              already-open Canvas screen. To find and launch a TV on your LAN, you
              also need an authorized local agent or a client with local MCP
              support on your computer.
            </li>
            <li>
              Install <code>nova-cast</code> on that computer. In Terminal on
              macOS or Linux, run:
              <pre>
                <code>
                  curl -fsSL https://downloads.ardabot.ai/install.sh | sh
                </code>
              </pre>
              On Windows x64, run in PowerShell:
              <pre>
                <code>irm https://downloads.ardabot.ai/install.ps1 | iex</code>
              </pre>
              The installer requires a published build for your platform.
              Install Chrome or Chromium for casting; if it is in a custom
              location, set <code>NOVA_HOST_CHROME</code> to its executable in
              your agent’s environment.
            </li>
            <li>
              Open a new terminal if the installer changed PATH. Check{" "}
              <code>nova-cast --version</code> and <code>nova-cast --help</code>
              . For local MCP, use the installed absolute binary path as the
              command and <code>["mcp"]</code> as its arguments. Keep one
              connector process open at a time.
            </li>
            <li>
              Ask your assistant to find screens, choose the display, and
              confirm what should play before casting. A clear request naming
              the screen and content can serve as that confirmation. Discovery
              does not start playback, and a busy TV is left alone. Keep the
              computer online while casting.
            </li>
          </ol>
          <p>
            Muse: coming soon. Muse-specific sign-in and pairing are not
            available yet.
          </p>
        </section>

        <section id="troubleshooting" aria-labelledby="troubleshooting-heading">
          <h2 id="troubleshooting-heading">Troubleshooting</h2>
          <details>
            <summary>No screen found</summary>
            <p>
              Check that the TV is powered on and supports Google Cast. Connect
              it and your computer to the same reachable local network, then
              search again. Guest Wi-Fi, separate VLANs or network isolation
              could prevent the devices from reaching each other.
            </p>
            <p>
              A firewall may block discovery or the Cast connection. Ask the
              computer or network owner to check mDNS traffic on UDP 5353 and
              Cast traffic on TCP 8009 under their policy. Keep the firewall
              enabled. An empty search does not confirm a network or firewall
              diagnosis.
            </p>
          </details>
          <details>
            <summary>Receiver didn’t start, or the canvas isn’t ready</summary>
            <p>
              Check the selected TV and its network connection. Keep the
              computer online and check that it can reach hosted Canvas. Ask your
              assistant to inspect the same screen and current session before
              trying again; a saved connection alone does not mean the screen is
              ready.
            </p>
            <p>
              An interrupted request may have reached Canvas. Check its status
              rather than sending the same action again as a new request. If a
              previous launch is uncertain, inspect the TV before approving
              another attempt.
            </p>
          </details>
          <details>
            <summary>Screen busy</summary>
            <p>
              Canvas Cast stops before starting a new stream when the TV is
              already playing something. Finish the current playback yourself
              when you are ready. Once the TV is idle, search again and confirm
              the cast.
            </p>
          </details>
          <details>
            <summary>Install couldn’t finish</summary>
            <p>
              Read the installer message in your terminal. If no build is
              published for your platform, use a supported computer with a
              published build. If the folder is not writable, set{" "}
              <code>NOVA_CAST_INSTALL_DIR</code> to a writable absolute
              directory in your user folder.
            </p>
            <p>
              For a checksum mismatch, stop and contact support; do not bypass
              the check. For a download failure, check internet access before
              retrying. If the command is not found after installation, open a
              new terminal or use the installed absolute binary path.
            </p>
            <p>
              A Chrome warning may appear even when installation succeeds.
              Install Chrome or Chromium, or set <code>NOVA_HOST_CHROME</code>{" "}
              to its executable, before casting.
            </p>
          </details>
          <details>
            <summary>Pairing a Canvas screen that is already open</summary>
            <p>
              The hosted connection controls a Canvas screen that is already open.
              Use the pairing details displayed on the screen you want to
              control and approve access to that canvas through the supported
              private connection flow. This path does not search your LAN or
              launch a TV.
            </p>
            <p>
              Keep pairing details out of ordinary chat, support email and
              shared screenshots. If pairing does not finish, follow the message
              for that attempt and contact support without including
              credentials.
            </p>
          </details>
        </section>

        <section id="manage" aria-labelledby="manage-heading">
          <h2 id="manage-heading">Stop, forget, disconnect</h2>
          <p>
            <strong>Stop casting:</strong> ask your assistant to stop the cast
            on the selected screen. Canvas Cast stops its stream and closes the
            local host. Wait for cleanup confirmation; the saved connection
            remains available for later.
          </p>
          <p>
            <strong>Forget a saved screen:</strong> ask your local assistant to
            forget that screen on this computer and confirm the removal. This
            removes the local saved connection. It does not stop playback or
            revoke hosted canvas control.
          </p>
          <p>
            <strong>Revoke canvas control:</strong> use the Canvas screen’s
            Disconnect control or ask your authorized assistant to disconnect
            that canvas. Pair again to grant future access. Stop casting
            separately if you also want playback stopped.
          </p>
          <p>
            <strong>Remove the connector:</strong> remove Canvas Cast in your
            Claude client’s connector settings. Client menus vary. Disconnect
            any canvas you want to revoke first; removing a connector is
            separate from stopping a cast or forgetting a local record.
          </p>
        </section>

        <section id="privacy" aria-labelledby="privacy-heading">
          <h2 id="privacy-heading">Data and privacy</h2>
          <p>
            Device discovery runs on your local network. Nothing plays without
            your confirmation of the screen and action. Local discovery does not
            mean cloud-free operation: casting uses the hosted Canvas service to
            deliver canvas content and control commands.
          </p>
          <p>
            Read the <a href="/privacy">Privacy Policy</a> for how Canvas handles
            content and connection information, and the{" "}
            <a href="/terms">Terms of Service</a> for terms of use.
          </p>
        </section>

        <section id="contact" aria-labelledby="contact-heading">
          <h2 id="contact-heading">Contact</h2>
          <p>
            Email <a href="mailto:support@ardabot.ai">support@ardabot.ai</a>. We
            respond within 2 business days.
          </p>
          <p>
            Include your operating system, Canvas Cast version and a description
            of what happened. Remove pairing codes, tokens, private links and
            other credentials from any error messages or screenshots you send.
          </p>
        </section>

        <footer>
          <p>
            Last updated{" "}
            <time dateTime="2026-10-14">2026-10-14</time>
          </p>
          <a href="/">Back to Canvas home</a>
        </footer>
      </article>
    </main>
  );
}
