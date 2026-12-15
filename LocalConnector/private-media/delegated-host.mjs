import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { MediaSession } from "./session.mjs";
import { serveSession } from "./server.mjs";
const cap = () => randomBytes(32).toString("base64url");
const fail = (code) => {
  throw Object.assign(Error(code), { code });
};
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${server.address().port}`),
    );
  });
const close = (server) =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
// Deliberately controlled and unprotected. No provider login, network requests,
// persistence, telemetry, or public publication of privately entered text.
const PILOT =
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; form-action \'none\'"><title>Canvas private control pilot</title><style>body{background:#171717;color:white;font:24px system-ui;margin:40px}input,textarea,button{font:24px system-ui;padding:14px;margin:12px 0;display:block;max-width:85%}textarea{width:720px;height:110px}.space{height:700px}</style><h1>Private control</h1><p>Controlled, unprotected pilot. Do not enter real account credentials.</p><label>Temporary note<textarea aria-label="Temporary note" autocomplete="off"></textarea></label><button id="clear">Clear note</button><p id="status">Ready</p><div class="space"></div><button id="bottom">Bottom control</button><script>document.querySelector("#clear").onclick=()=>{document.querySelector("textarea").value="";document.querySelector("#status").textContent="Cleared"};document.querySelector("#bottom").onclick=()=>document.querySelector("#status").textContent="Bottom activated";</script>';

// Driver navigates ONLY the ordinary outer renderer to the public, blank-only
// receiver. The secret-owning browser is never registered with agent-browser.
export function createDelegatedHost({
  chromium,
  executablePath,
  driver,
  now = Date.now,
  sessionMS = 300000,
  beginMS = 8000,
}) {
  let active,
    closing,
    restorePending = false;
  let queue = Promise.resolve();
  const serial = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };
  async function teardown() {
    if (closing) return closing;
    const old = active;
    active = undefined;
    if (!old) {
      if (restorePending) {
        await driver.restore();
        restorePending = false;
      }
      return { ok: true };
    }
    closing = (async () => {
      old.session?.suspend();
      await old.broker?.close().catch(() => {});
      if (!old.broker) await old.session?.close().catch(() => {});
      if (old.receiver) await close(old.receiver);
      if (old.fixture) await close(old.fixture);
      // Never return source/input or browser error details to ordinary tools.
      if (old.presented || restorePending) {
        restorePending = true;
        await driver.restore();
        restorePending = false;
      }
      return { ok: true };
    })();
    try {
      return await closing;
    } finally {
      closing = undefined;
    }
  }
  async function begin(id) {
    if (active || closing || restorePending) fail("private_control_busy");
    const state = { id, expiresAt: now() + sessionMS };
    active = state;
    const deadline = Date.now() + beginMS;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), beginMS);
    const check = () => abort.signal.throwIfAborted();
    try {
      await driver.ready(abort.signal);
      check();
      state.fixture = createServer((req, res) => {
        if (req.url !== "/pilot") {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, {
          "content-type": "text/html",
          "cache-control": "no-store",
        });
        res.end(PILOT);
      });
      const origin = await listen(state.fixture);
      state.session = new MediaSession({
        scope: ["delegated-display", id, "isolated-host"],
        adapter: {
          controlledFixture: true,
          presentation: "trusted-fixture-whole-tab-v1",
          origin,
          startPath: "/pilot",
          playbackPaths: [],
          media: [],
        },
        ownerMs: sessionMS,
      });
      await state.session.launch(
        {
          async launchPersistentContext(path, options) {
            check();
            const context = await chromium.launchPersistentContext(path, {
              ...options,
              timeout: Math.min(beginMS, 5000),
            });
            if (abort.signal.aborted) {
              await context.close();
              check();
            }
            abort.signal.addEventListener(
              "abort",
              () => {
                void context.close().catch(() => {});
              },
              { once: true },
            );
            return context;
          },
        },
        executablePath,
      );
      check();
      const receiverCapability = cap();
      state.broker = await serveSession(state.session, {
        ownerCapability: cap(),
        agentCapability: cap(),
        receiverCapability,
      });
      let receiverOrigin;
      state.receiver = createServer(async (req, res) => {
        try {
          if (
            req.headers.host !== new URL(receiverOrigin).host ||
            (req.headers.origin && req.headers.origin !== receiverOrigin) ||
            (req.headers["sec-fetch-site"] &&
              !["same-origin", "none"].includes(req.headers["sec-fetch-site"]))
          )
            fail("origin_denied");
          const url = new URL(req.url, receiverOrigin);
          if (
            url.search ||
            ![
              "/receiver",
              "/receiver/connect",
              "/receiver/status",
              "/receiver/ack",
            ].includes(url.pathname)
          )
            fail("not_found");
          const chunks = [];
          let size = 0;
          for await (const c of req) {
            size += c.length;
            if (size > 4096) fail("invalid_request");
            chunks.push(c);
          }
          const response = await fetch(state.broker.origin + url.pathname, {
            method: req.method,
            headers: {
              authorization: "Bearer " + receiverCapability,
              ...(req.method === "POST"
                ? { "content-type": "application/json" }
                : {}),
              ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
            },
            ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
            redirect: "error",
            signal: AbortSignal.timeout(3000),
          });
          const headers = {
            "content-type":
              response.headers.get("content-type") || "application/json",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          };
          if (response.headers.get("set-cookie"))
            headers["set-cookie"] = response.headers.get("set-cookie");
          res.writeHead(response.status, headers);
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch {
          res.writeHead(403, { "cache-control": "no-store" });
          res.end();
        }
      });
      receiverOrigin = await listen(state.receiver);
      state.presented = true;
      await driver.present(
        receiverOrigin + "/receiver",
        abort.signal,
        deadline,
      );
      check();
      const ticket = await state.session.beginHandoff();
      state.key = state.session.claim(ticket.token);
      if (active !== state) fail("private_control_expired");
      return { ok: true };
    } catch {
      await teardown().catch(() => {});
      fail("private_control_start_failed");
    } finally {
      clearTimeout(timer);
    }
  }
  async function command({ sessionID, action, args = {} }) {
    if (action === "begin") return begin(sessionID);
    if (action === "cancel" || action === "done") {
      if (active && active.id !== sessionID) fail("private_control_invalid");
      return teardown();
    }
    if (!active || active.id !== sessionID) fail("private_control_invalid");
    if (now() >= active.expiresAt) {
      await teardown();
      fail("private_control_expired");
    }
    const state = active;
    if (action === "frame") {
      const frame = await state.session.privateFrame(state.key);
      if (active !== state) fail("private_control_invalid");
      return { ok: true, jpeg: frame.toString("base64") };
    }
    if (action === "input") {
      await state.session.privateInput(state.key, args);
      if (active !== state) fail("private_control_invalid");
      return { ok: true };
    }
    fail("private_control_action_invalid");
  }
  return {
    command: (item) => serial(() => command(item)),
    close: () => serial(teardown),
    tick: () =>
      serial(async () => {
        if (restorePending || (active && now() >= active.expiresAt))
          await teardown();
      }),
    status() {
      return { active: !!active || restorePending };
    },
  };
}
