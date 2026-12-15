// Local, opt-in foundation. No production bootstrap, provider adapter, CDP socket,
// legacy browser registration, or real-account provisioning is exposed here.
import {
  randomBytes,
  createHash,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  chmod,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
const nonce = () => randomBytes(32).toString("base64url");
export const fault = (code) => Object.assign(new Error(code), { code });
export function exact(value, fields) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !fields.includes(k))
  )
    throw fault("invalid_request");
}
export function equal(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}
export class PrivateVault {
  #versions = new Map();
  #commits = new Map();
  revokePending(scope) {
    const path = this.path(scope);
    this.#versions.set(path, (this.#versions.get(path) || 0) + 1);
  }
  commit(path, task) {
    const work = (this.#commits.get(path) || Promise.resolve())
      .catch(() => {})
      .then(task);
    this.#commits.set(path, work);
    return work.finally(() => {
      if (this.#commits.get(path) === work) this.#commits.delete(path);
    });
  }
  constructor(directory, key) {
    if (!Buffer.isBuffer(key) || key.length !== 32)
      throw fault("vault_key_required");
    this.directory = directory;
    this.key = key;
  }
  path(scope) {
    return join(
      this.directory,
      createHash("sha256").update(JSON.stringify(scope)).digest("hex") + ".bin",
    );
  }
  async save(scope, state) {
    const path = this.path(scope),
      version = this.#versions.get(path) || 0;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(scope)));
    const plain = JSON.stringify(state);
    if (Buffer.byteLength(plain) > 1024 * 1024 - 28)
      throw fault("vault_too_large");
    const body = Buffer.concat([
      iv,
      cipher.update(plain),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const temp = path + "." + nonce();
    try {
      await writeFile(temp, body, { mode: 0o600, flag: "wx" });
      await this.commit(path, async () => {
        if ((this.#versions.get(path) || 0) !== version)
          throw fault("vault_write_revoked");
        await rename(temp, path);
      });
    } finally {
      await rm(temp, { force: true });
    }
  }
  async load(scope) {
    try {
      const data = await readFile(this.path(scope));
      if (data.length > 1024 * 1024) throw fault("vault_invalid");
      const cipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        data.subarray(0, 12),
      );
      cipher.setAAD(Buffer.from(JSON.stringify(scope)));
      cipher.setAuthTag(data.subarray(-16));
      return JSON.parse(
        Buffer.concat([
          cipher.update(data.subarray(12, -16)),
          cipher.final(),
        ]).toString(),
      );
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw fault("vault_invalid");
    }
  }
  async forget(scope) {
    this.revokePending(scope);
    const path = this.path(scope);
    await this.commit(path, () => rm(path, { force: true }));
  }
}
export class MediaSession {
  #browser;
  #context;
  #page;
  #capture;
  #cdp;
  #target;
  #extension;
  #ticket;
  #owner;
  #queue = Promise.resolve();
  #receiver;
  #closed = false;
  #profile;
  #profileCleanup;
  #pendingNavigation;
  #captureReady = false;
  #rtcID;
  #lastRtcID;
  #stopCapture = Promise.resolve();
  #pending = 0;
  #frameBusy = false;
  constructor({
    scope,
    adapter,
    vault,
    now = Date.now,
    handoffMs = 60000,
    ownerMs = 300000,
  }) {
    if (
      !Array.isArray(scope) ||
      scope.length !== 3 ||
      scope.some((x) => typeof x !== "string" || !x)
    )
      throw fault("scope_required");
    // Trusted host configuration, never supplied by an agent command.
    if (!adapter || !adapter.origin || !adapter.playbackPaths || !adapter.media)
      throw fault("adapter_required");
    if (
      new URL(adapter.origin).hostname !== "127.0.0.1" ||
      new URL(adapter.origin).protocol !== "http:" ||
      new URL(adapter.origin).origin !== adapter.origin ||
      adapter.controlledFixture !== true ||
      adapter.presentation !== "trusted-fixture-whole-tab-v1"
    )
      throw fault("provider_not_qualified");
    Object.assign(this, {
      scope: [...scope],
      adapter: structuredClone(adapter),
      vault,
      now,
      handoffMs,
      ownerMs,
    });
    this.mode = "private";
    this.epoch = 1;
    this.ready = false;
    this.remember = false;
  }
  async launch(chromium, executablePath) {
    let stage = "process";
    try {
      this.#profile = await mkdtemp(join(tmpdir(), "canvas-private-browser-"));
      this.#context = await chromium.launchPersistentContext(this.#profile, {
        executablePath,
        headless: true,
        chromiumSandbox: true,
        viewport: { width: 960, height: 540 },
        serviceWorkers: "block",
        acceptDownloads: false,
        ignoreDefaultArgs: ["--disable-extensions", "--mute-audio"],
        args: [
          "--enable-unsafe-extension-debugging",
          "--disable-features=DisableLoadExtensionCommandLineSwitch",
          "--autoplay-policy=no-user-gesture-required",
          "--auto-accept-this-tab-capture",
        ],
      });
      this.#browser = this.#context.browser();
      this.#browser.on("disconnected", () => {
        this.suspend();
        this.#closed = true;
        // Cleanup after an unexpected browser crash; no public auto-resume.
        void this.cleanupProfile().catch(() => {});
      });
      stage = "cdp";
      this.#cdp = await this.#browser.newBrowserCDPSession();
      stage = "extension";
      this.#extension = (
        await this.#cdp.send("Extensions.loadUnpacked", {
          path: fileURLToPath(new URL("../host/extension/", import.meta.url)),
        })
      ).id;
      stage = "context";
      const saved = this.vault ? await this.vault.load(this.scope) : undefined;
      if (saved) {
        await this.#context.addCookies(saved.cookies);
        const originState = saved.origins.find(
          (entry) => entry.origin === this.adapter.origin,
        );
        if (originState) {
          // Seed once before any provider document runs. An init script would
          // replay stale credentials after logout, reload, or iframe creation.
          const restore = await this.#context.newPage();
          try {
            const restoreURL = this.adapter.origin + "/__canvas_private_restore__";
            await restore.route("**/*", (route) =>
              route.request().url() === restoreURL
                ? route.fulfill({
                    status: 200,
                    contentType: "text/html",
                    headers: { "content-security-policy": "default-src 'none'" },
                    body: "<!doctype html><title>Storage restore</title>",
                  })
                : route.abort(),
            );
            await restore.goto(restoreURL, { timeout: 5000 });
            await restore.evaluate((items) => {
              for (const item of items)
                localStorage.setItem(item.name, item.value);
            }, originState.localStorage);
          } finally {
            await restore.close();
          }
        }
      }
      stage = "page";
      this.#page = this.#context.pages()[0] || (await this.#context.newPage());
      this.#page.setDefaultTimeout(2500);
      this.#page.setDefaultNavigationTimeout(5000);
      // Playwright routing misses later redirect hops. A response-stage CDP
      // guard checks every browser redirect before Chrome follows Location.
      // It preserves browser POST/302 cookie and navigation semantics.
      const redirectGuard = await this.#context.newCDPSession(this.#page);
      redirectGuard.on("Fetch.requestPaused", async (event) => {
        try {
          const location = event.responseHeaders?.find((h) => h.name.toLowerCase() === "location")?.value;
          if (event.responseStatusCode >= 300 && event.responseStatusCode < 400 && location) {
            const destination = new URL(location, event.request.url);
            if (destination.origin !== this.adapter.origin || destination.username || destination.password ||
                (this.mode === "public" && event.resourceType === "Document")) {
              this.suspend();
              await redirectGuard.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" });
              return;
            }
          }
          await redirectGuard.send("Fetch.continueRequest", { requestId: event.requestId });
        } catch {
          this.suspend();
          await redirectGuard.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        }
      });
      await redirectGuard.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
      await this.#context.route("**/*", async (route) => {
        try {
          const request = route.request(),
            url = new URL(request.url());
          if (
            url.protocol === "chrome-extension:" &&
            url.hostname === this.#extension
          )
            return route.continue();
          if (url.origin !== this.adapter.origin) {
            this.suspend();
            return route.abort();
          }
          if (
            this.mode === "public" &&
            request.isNavigationRequest() &&
            (request.frame() !== this.#page.mainFrame() ||
              !this.safeURL(url.href))
          ) {
            this.suspend();
            if (request.frame() === this.#page.mainFrame())
              this.#pendingNavigation = url.href;
            return route.abort();
          }
          if (!request.isNavigationRequest() || this.mode === "public") {
            // Playwright routes only the first request of an HTTP redirect chain.
            // Inspect a zero-redirect response before the browser can follow Location.
            // Subresource redirects are unsupported, including worker fetches
            // whose separate CDP targets bypass the page response guard.
            const response = await route.fetch({
              maxRedirects: 0,
              timeout: 4000,
            });
            if (
              response.status() >= 300 &&
              response.status() < 400 &&
              response.headers().location
            ) {
              const destination = new URL(response.headers().location, url);
              this.suspend();
              if (destination.origin === this.adapter.origin)
                this.#pendingNavigation = destination.href;
              return route.abort();
            }
            return route.fulfill({ response });
          }
          await route.continue();
        } catch {
          this.suspend();
          await route.abort().catch(() => {});
        }
      });
      this.#page.on("dialog", (dialog) => {
        this.suspend();
        void dialog.dismiss().catch(() => {});
      });
      this.#page.on("crash", () => this.suspend());
      // Binding belongs only to the extension page; provider pages never receive it.
      stage = "capture_page";
      this.#capture = await this.#context.newPage();
      this.#context.on("page", (page) => {
        if (page !== this.#page && page !== this.#capture) {
          this.suspend();
          void page.close().catch(() => {});
        }
      });
      stage = "capture_navigation";
      await this.#capture.goto(
        `chrome-extension://${this.#extension}/capture.html`,
      );
      stage = "initial_navigation";
      await this.#page.goto(this.adapter.origin + this.adapter.startPath);
      return this;
    } catch {
      await this.close();
      throw fault("browser_start_failed_" + stage);
    }
  }
  safeURL(value) {
    try {
      const u = new URL(value);
      return (
        u.origin === this.adapter.origin &&
        !u.search &&
        !u.hash &&
        this.adapter.playbackPaths.includes(u.pathname)
      );
    } catch {
      return false;
    }
  }
  suspend() {
    this.vault?.revokePending?.(this.scope);
    const oldEpoch = this.epoch;
    this.mode = "private";
    this.ready = false;
    this.epoch++;
    this.#ticket = undefined;
    this.#owner = undefined;
    if (this.#capture) {
      const rtcID = this.#rtcID;
      this.#rtcID = undefined;
      this.#stopCapture = this.#capture
        .evaluate(
          ({ epoch, rtcID }) => {
            globalThis.stopRecording?.(epoch);
            if (rtcID)
              return globalThis.rtcCommand?.({ action: "stop", rtcID });
          },
          { epoch: oldEpoch, rtcID },
        )
        .catch(() => {});
    }
  }
  receiverConnect(id) {
    if (this.#receiver && !equal(this.#receiver.id, id))
      throw fault("receiver_already_connected");
    if (!this.#receiver) this.#receiver = { id: nonce(), ack: 0 };
    return this.#receiver.id;
  }
  receiverValid(id) {
    if (!this.#receiver || !equal(this.#receiver.id, id))
      throw fault("receiver_invalid");
  }
  receiverAck(id, epoch) {
    this.receiverValid(id);
    if (epoch === this.epoch && this.mode === "private") {
      this.#receiver.ack = epoch;
      this.ready = true;
    }
  }
  publicStatus() {
    return { mode: this.mode, epoch: this.epoch };
  }
  async receiverOffer() {
    if (this.mode !== "public" || this.#closed) throw fault("private_mode");
    const epoch = this.epoch,
      rtcID = nonce();
    this.#rtcID = rtcID;
    this.#lastRtcID = rtcID;
    const offer = await this.#capture.evaluate(
      (rtcID) =>
        globalThis.rtcCommand({ action: "offer", rtcID, iceServers: [] }),
      rtcID,
    );
    if (this.mode !== "public" || this.epoch !== epoch || this.#rtcID !== rtcID)
      throw fault("private_mode");
    if (!offer.ok) throw fault("capture_failed");
    return { rtcID, sdp: offer.sdp, epoch };
  }
  async receiverAnswer(rtcID, sdp) {
    if (
      this.mode !== "public" ||
      this.#rtcID !== rtcID ||
      typeof sdp !== "string" ||
      sdp.length > 64000
    )
      throw fault("private_mode");
    const epoch = this.epoch;
    const result = await this.#capture.evaluate(
      (args) => globalThis.rtcCommand({ action: "answer", ...args }),
      { rtcID, sdp },
    );
    if (
      this.mode !== "public" ||
      this.epoch !== epoch ||
      !result.ok ||
      !result.accepted
    )
      throw fault("private_mode");
    return { ok: true };
  }
  receiverTouch() {
    const rtcID = this.#rtcID;
    if (this.mode === "public" && rtcID)
      void this.#capture
        .evaluate(
          (id) => globalThis.rtcCommand({ action: "touch", rtcID: id }),
          rtcID,
        )
        .catch(() => this.suspend());
  }
  async beginHandoff() {
    if (this.#closed) throw fault("session_closed");
    this.suspend();
    const epoch = this.epoch;
    await Promise.race([
      Promise.all([this.#queue, this.#stopCapture]),
      new Promise((_, reject) => {
        const timer = setTimeout(
          () => reject(fault("control_quiescence_timeout")),
          3000,
        );
        timer.unref?.();
      }),
    ]);
    const end = Date.now() + 3000;
    while (this.#receiver && this.#receiver.ack !== epoch && Date.now() < end)
      await new Promise((r) => setTimeout(r, 20));
    if (
      this.epoch !== epoch ||
      (this.#receiver && this.#receiver.ack !== epoch)
    )
      throw fault("receiver_privacy_unconfirmed");
    if (this.#pendingNavigation) {
      const url = this.#pendingNavigation;
      this.#pendingNavigation = undefined;
      await this.#page.goto(url);
      if (this.epoch !== epoch) throw fault("stale_operation");
    }
    this.ready = true;
    const token = nonce();
    this.#ticket = { token, epoch, expires: this.now() + this.handoffMs };
    return { token, expiresAt: this.#ticket.expires };
  }
  claim(token) {
    const t = this.#ticket;
    if (
      !t ||
      !equal(t.token, token) ||
      t.epoch !== this.epoch ||
      t.expires <= this.now() ||
      !this.ready
    )
      throw fault("handoff_invalid");
    this.#ticket = undefined;
    const key = nonce();
    this.#owner = {
      key,
      epoch: this.epoch,
      expires: this.now() + this.ownerMs,
    };
    return key;
  }
  ownerValid(key) {
    if (
      !this.#owner ||
      !equal(this.#owner.key, key) ||
      this.#owner.epoch !== this.epoch ||
      this.#owner.expires <= this.now() ||
      this.mode !== "private" ||
      !this.ready ||
      this.#closed
    )
      throw fault("owner_session_invalid");
  }
  async privateFrame(key) {
    this.ownerValid(key);
    if (this.#frameBusy) throw fault("frame_busy");
    this.#frameBusy = true;
    const epoch = this.epoch;
    try {
      const frame = await this.#page.screenshot({
        type: "jpeg",
        quality: 65,
        timeout: 2500,
      });
      this.ownerValid(key);
      if (epoch !== this.epoch) throw fault("stale_operation");
      return frame;
    } finally {
      this.#frameBusy = false;
    }
  }
  bounded(work) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        this.suspend();
        void this.#browser?.close().catch(() => {});
        reject(fault("control_timeout"));
      }, 6000);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }
  enqueue(task) {
    if (this.#pending >= 16) return Promise.reject(fault("control_busy"));
    this.#pending++;
    const work = this.bounded(this.#queue.then(task)).finally(
      () => this.#pending--,
    );
    this.#queue = work.catch(() => {});
    return work;
  }
  privateInput(key, args) {
    return this.enqueue(() => this.#input(key, args));
  }
  async #input(key, args) {
    this.ownerValid(key);
    exact(args, ["action", "x", "y", "text", "key", "delta"]);
    const page = this.#page;
    if (
      args.action === "tap" &&
      Number.isFinite(args.x) &&
      Number.isFinite(args.y) &&
      args.x >= 0 &&
      args.x <= 1 &&
      args.y >= 0 &&
      args.y <= 1
    )
      await page.mouse.click(args.x * 960, args.y * 540);
    else if (
      args.action === "text" &&
      typeof args.text === "string" &&
      args.text.length <= 4096
    )
      await page.keyboard.insertText(args.text);
    else if (
      args.action === "key" &&
      ["Enter", "Tab", "Backspace", "ArrowLeft", "ArrowRight"].includes(
        args.key,
      )
    )
      await page.keyboard.press(args.key);
    else if (
      args.action === "scroll" &&
      Number.isFinite(args.delta) &&
      Math.abs(args.delta) <= 1080
    ) {
      await page.mouse.move(480, 270);
      await page.mouse.wheel(0, args.delta);
    } else throw fault("invalid_input");
    // A navigation may revoke the owner capability; reconnect requires a fresh owner handoff.
    if (this.#closed) throw fault("session_closed");
    return { ok: true };
  }
  resume(key, args) {
    return this.enqueue(() => this.#resume(key, args));
  }
  async #resume(key, { remember = false } = {}) {
    this.ownerValid(key);
    if (typeof remember !== "boolean") throw fault("invalid_request");
    if (
      !this.safeURL(this.#page.url()) ||
      this.#page.frames().length !== 1 ||
      (await this.#page.locator("input[type=password],iframe").count())
    )
      throw fault("needs_user");
    if (remember && !this.vault) throw fault("remember_unavailable");
    const epoch = this.epoch;
    if (remember) {
      const state = await this.#context.storageState();
      this.ownerValid(key);
      await this.vault.save(this.scope, state);
    } else if (this.vault) await this.vault.forget(this.scope);
    this.ownerValid(key);
    if (epoch !== this.epoch) throw fault("stale_operation");
    this.remember = remember;
    this.#owner = undefined;
    this.mode = "public";
    this.ready = false;
    try {
      await this.startCapture();
    } catch (e) {
      this.suspend();
      throw fault(e.code || "capture_failed");
    }
    return this.publicStatus();
  }
  async startCapture() {
    let stage = "target";
    try {
      if (!this.#captureReady) {
        const pageCDP = await this.#context.newCDPSession(this.#page);
        const { targetInfo } = await pageCDP.send("Target.getTargetInfo");
        const targets = await this.#cdp.send("Target.getTargets", {
          filter: [{ type: "tab", exclude: false }, { exclude: true }],
        });
        const matches = targets.targetInfos.filter(
          (t) => t.url === this.#page.url(),
        );
        const target =
          matches.length === 1 && targetInfo.url === this.#page.url()
            ? matches[0]
            : undefined;
        if (!target) throw fault("capture_target_missing");
        this.#target = target.targetId;
        stage = "activate";
        await this.#cdp.send("Target.activateTarget", {
          targetId: this.#target,
        });
        stage = "grant";
        await this.#cdp.send("Extensions.triggerAction", {
          id: this.#extension,
          targetId: this.#target,
        });
        stage = "tab";
        const tab = await this.#capture.evaluate(
          async (url) =>
            (await chrome.tabs.query({})).find((t) => t.url === url)?.id,
          this.#page.url(),
        );
        if (!tab) throw fault("capture_target_missing");
        stage = "stream";
        await this.#capture.evaluate((id) => globalThis.startCapture(id), tab);
        stage = "resize";
        await this.#capture.evaluate(() =>
          globalThis.resizeCapture({
            suggestedBackingStore: { width: 960, height: 540 },
          }),
        );
        this.#captureReady = true;
      }
      if (this.mode !== "public") throw fault("stale_operation");
    } catch {
      this.#captureReady = false;
      this.#target = undefined;
      await this.#capture
        .evaluate(() => globalThis.disposeCapture?.())
        .catch(() => {});
      throw fault("capture_failed_" + stage);
    }
  }
  agent(args) {
    // Serialize agent operations, but owner revocation always cuts ahead of this queue.
    const epoch = this.epoch;
    const task = async () => {
      exact(args, ["action", "id", "query", "seconds", "value", "enabled"]);
      if (this.mode !== "public" || this.#closed || epoch !== this.epoch)
        throw fault("needs_user");
      if (!this.safeURL(this.#page.url())) {
        this.suspend();
        throw fault("needs_user");
      }
      const { action } = args;
      if (action === "search") {
        if (typeof args.query !== "string" || args.query.length > 100)
          throw fault("invalid_request");
        // Trusted catalog only. Never return arbitrary DOM text, URLs or account data.
        return {
          items: this.adapter.media
            .filter((x) =>
              x.title.toLowerCase().includes(args.query.toLowerCase()),
            )
            .slice(0, 20)
            .map(({ id, title }) => ({ id, title })),
        };
      }
      if (action === "open" || action === "select") {
        const item = this.adapter.media.find((x) => x.id === args.id);
        if (!item || !this.safeURL(this.adapter.origin + item.path))
          throw fault("unsupported_media");
        await this.#page.goto(this.adapter.origin + item.path);
      } else if (action !== "status") {
        if (
          ![
            "play",
            "pause",
            "seek",
            "volume",
            "captions",
            "fullscreen",
          ].includes(action)
        )
          throw fault("unsupported_action");
        if (
          action === "seek" &&
          (!Number.isFinite(args.seconds) ||
            args.seconds < 0 ||
            args.seconds > 86400)
        )
          throw fault("invalid_request");
        if (
          action === "volume" &&
          (!Number.isFinite(args.value) || args.value < 0 || args.value > 1)
        )
          throw fault("invalid_request");
        if (
          ["captions", "fullscreen"].includes(action) &&
          typeof args.enabled !== "boolean"
        )
          throw fault("invalid_request");
        await this.#page.evaluate(async (a) => {
          const v = document.querySelector("video");
          if (!v) return;
          if (a.action === "play") await v.play();
          if (a.action === "pause") v.pause();
          if (a.action === "seek") {
            const target = Math.min(
              a.seconds,
              Number.isFinite(v.duration) ? v.duration : a.seconds,
            );
            if (Math.abs(v.currentTime - target) > 0.01) {
              const done = new Promise((resolve) =>
                v.addEventListener("seeked", resolve, { once: true }),
              );
              v.currentTime = target;
              await done;
            }
          }
          if (a.action === "volume") v.volume = a.value;
          if (a.action === "captions")
            for (const t of v.textTracks)
              t.mode = a.enabled ? "showing" : "disabled";
          if (a.action === "fullscreen") {
            if (a.enabled) await v.requestFullscreen();
            else if (document.fullscreenElement)
              await document.exitFullscreen();
          }
        }, args);
      }
      const state = await this.#page.evaluate(() => {
        const v = document.querySelector("video");
        if (!v) return { supported: false };
        return {
          supported: true,
          playing: !v.paused && !v.ended && v.readyState >= 2,
          muted: v.muted,
          volume: v.volume,
          currentTime: Number.isFinite(v.currentTime) ? v.currentTime : null,
          duration: Number.isFinite(v.duration) ? v.duration : null,
          hostFullscreen: document.fullscreenElement === v,
          captionsAvailable: v.textTracks.length > 0,
          captions: Array.from(v.textTracks).some((t) => t.mode === "showing"),
          audioOutput: "unverified",
          receiverFullscreen: "unknown",
        };
      });
      if (!this.safeURL(this.#page.url())) this.suspend();
      if (this.mode !== "public" || epoch !== this.epoch)
        throw fault("needs_user");
      return state;
    };
    return this.enqueue(task).catch((error) => {
      if (this.mode !== "public")
        throw fault(
          error.code === "control_timeout" ? "control_timeout" : "needs_user",
        );
      throw error;
    });
  }
  cancel(key) {
    this.ownerValid(key);
    this.suspend();
    return this.publicStatus();
  }
  async disconnect() {
    this.suspend();
    await this.close();
    await this.#queue;
  }
  async forget() {
    this.suspend();
    const forgotten = this.vault?.forget(this.scope);
    await this.close();
    await forgotten;
    this.remember = false;
  }
  async captureHealth() {
    return this.#capture.evaluate(
      async (rtcID) => ({
        error: globalThis.captureError || null,
        stats: globalThis.captureStats?.(),
        rtc: await globalThis.rtcCommand?.({ action: "stats", rtcID }),
      }),
      this.#lastRtcID,
    );
  }
  cleanupProfile() {
    return (this.#profileCleanup ||= this.#profile
      ? rm(this.#profile, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        })
      : Promise.resolve());
  }
  async close() {
    this.suspend();
    this.#closed = true;
    if (this.#browser) await this.#browser.close().catch(() => {});
    await this.cleanupProfile();
  }
}
