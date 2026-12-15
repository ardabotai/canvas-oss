import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTLSServer } from "node:https";
import { equal, exact, fault } from "./session.mjs";
import { takeoverHTML, receiverHTML, ownerLoginHTML } from "./ui.mjs";
// Capabilities come from a trusted owner bootstrap. This prototype does not
// create live grants, bind a LAN listener, or register with the existing CLI.
export async function serveSession(
  session,
  { ownerCapability, agentCapability, receiverCapability, ownerAuth, tls },
) {
  const caps = [ownerCapability, agentCapability, receiverCapability];
  if (
    caps.some(
      (x) => typeof x !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(x),
    ) ||
    new Set(caps).size !== 3
  )
    throw fault("capabilities_required");
  if (ownerAuth && ownerAuth.user !== session.scope[0])
    throw fault("owner_scope_mismatch");
  if (
    ownerAuth?.scope &&
    JSON.stringify(ownerAuth.scope) !== JSON.stringify(session.scope)
  )
    throw fault("owner_scope_mismatch");
  let origin;
  const suffix = randomBytes(8).toString("hex"),
    ownerName = "ownerGrant_" + suffix,
    privateName = "privateOwner_" + suffix,
    receiverName = "receiverLease_" + suffix;
  const handler = async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader(
      "content-security-policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const json = (status, value) => {
      if (tls && res.hasHeader("set-cookie"))
        res.setHeader("set-cookie", res.getHeader("set-cookie") + "; Secure");
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const auth = (cap) => equal(req.headers.authorization, "Bearer " + cap);
    const cookie = (name) =>
      (req.headers.cookie || "")
        .split("; ")
        .find((x) => x.startsWith(name + "="))
        ?.slice(name.length + 1);
    const owner = async () =>
      ownerAuth
        ? await ownerAuth.valid(cookie(ownerName))
        : auth(ownerCapability) || equal(cookie(ownerName), ownerCapability);
    const receiverID = () => cookie(receiverName);
    const key = () => cookie(privateName);
    let body = {};
    try {
      if (
        req.headers.host !== new URL(origin).host ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        throw fault("request_origin_denied");
      if (
        req.headers["sec-fetch-site"] &&
        !["same-origin", "none"].includes(req.headers["sec-fetch-site"])
      )
        throw fault("request_origin_denied");
      const url = new URL(req.url, origin);
      if (url.search || url.hash) throw fault("invalid_request");
      const path = url.pathname;
      if (req.method === "POST") {
        if (req.headers["content-type"] !== "application/json")
          throw fault("invalid_request");
        let length = 0,
          chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 8192) throw fault("invalid_request");
          chunks.push(chunk);
        }
        body = JSON.parse(Buffer.concat(chunks).toString());
      }
      if (
        path === "/owner/login" &&
        req.method === "GET" &&
        ownerAuth?.kind === "synthetic-fixture"
      ) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(ownerLoginHTML);
      }
      if (path === "/owner/login" && req.method === "POST" && ownerAuth) {
        exact(body, ["user", "password"]);
        const grant = await ownerAuth.login(body.user, body.password);
        session.suspend();
        res.setHeader(
          "set-cookie",
          ownerName +
            "=" +
            grant +
            "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
            Math.floor(ownerAuth.ttlMs / 1000),
        );
        return json(200, { ok: true });
      }
      if (
        path === "/owner/logout" &&
        req.method === "POST" &&
        ownerAuth &&
        (await owner())
      ) {
        exact(body, []);
        ownerAuth?.revoke();
        session.suspend();
        res.setHeader(
          "set-cookie",
          ownerName + "=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
        );
        return json(200, { ok: true });
      }
      if (
        path === "/owner/session" &&
        req.method === "POST" &&
        (await owner()) &&
        !ownerAuth
      ) {
        exact(body, []);
        res.setHeader(
          "set-cookie",
          ownerName +
            "=" +
            ownerCapability +
            "; HttpOnly; SameSite=Strict; Path=/owner; Max-Age=3600",
        );
        return json(200, { ok: true });
      }
      if (
        path === "/agent" &&
        req.method === "POST" &&
        auth(agentCapability) &&
        body.action === "request_control"
      ) {
        exact(body, ["action"]);
        return json(200, {
          url: origin + "/takeover",
          requiresOwnerAuthentication: true,
        });
      }
      if (
        path === "/owner/handoff" &&
        req.method === "POST" &&
        (await owner())
      ) {
        exact(body, []);
        const ticket = await session.beginHandoff();
        return json(200, {
          url: origin + "/takeover#" + ticket.token,
          expiresAt: ticket.expiresAt,
        });
      }
      if (
        path === "/owner/forget" &&
        req.method === "POST" &&
        (await owner())
      ) {
        exact(body, []);
        await session.forget();
        return json(200, { ok: true });
      }
      if (
        path === "/owner/disconnect" &&
        req.method === "POST" &&
        (await owner())
      ) {
        exact(body, []);
        await session.disconnect();
        return json(200, { ok: true });
      }
      if (path === "/agent" && req.method === "POST" && auth(agentCapability))
        return json(200, await session.agent(body));
      if (path === "/takeover" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(takeoverHTML);
      }
      if (
        path.startsWith("/private/") &&
        ownerAuth &&
        !(await ownerAuth.valid(cookie(ownerName)))
      ) {
        throw fault("owner_session_invalid");
      }
      if (path === "/private/claim" && req.method === "POST") {
        exact(body, ["token"]);
        const grant = session.claim(body.token);
        res.setHeader(
          "set-cookie",
          privateName +
            "=" +
            grant +
            "; HttpOnly; SameSite=Strict; Path=/private; Max-Age=300",
        );
        return json(200, { ok: true });
      }
      if (path.startsWith("/private/")) {
        session.ownerValid(key());
        if (path === "/private/check" && req.method === "POST") {
          exact(body, []);
          return json(200, { ok: true });
        }
        if (path === "/private/frame" && req.method === "GET") {
          const frame = await session.privateFrame(key());
          res.writeHead(200, { "content-type": "image/jpeg" });
          return res.end(frame);
        }
        if (path === "/private/input" && req.method === "POST")
          return json(200, await session.privateInput(key(), body));
        if (path === "/private/done" && req.method === "POST") {
          exact(body, ["remember"]);
          return json(200, await session.resume(key(), body));
        }
        if (path === "/private/cancel" && req.method === "POST") {
          exact(body, []);
          return json(200, session.cancel(key()));
        }
      }
      if (path.startsWith("/receiver") && auth(receiverCapability)) {
        if (path === "/receiver" && req.method === "GET") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(receiverHTML);
        }
        if (path === "/receiver/connect" && req.method === "POST") {
          exact(body, []);
          const id = session.receiverConnect(receiverID());
          res.setHeader(
            "set-cookie",
            receiverName +
              "=" +
              id +
              "; HttpOnly; SameSite=Strict; Path=/receiver",
          );
          return json(200, { ok: true });
        }
        session.receiverValid(receiverID());
        if (path === "/receiver/status" && req.method === "GET") {
          session.receiverTouch();
          return json(200, session.publicStatus());
        }
        if (path === "/receiver/ack" && req.method === "POST") {
          exact(body, ["epoch"]);
          session.receiverAck(receiverID(), body.epoch);
          return json(200, { ok: true });
        }
        if (path === "/receiver/offer" && req.method === "POST") {
          exact(body, []);
          return json(200, await session.receiverOffer());
        }
        if (path === "/receiver/answer" && req.method === "POST") {
          exact(body, ["rtcID", "sdp"]);
          return json(200, await session.receiverAnswer(body.rtcID, body.sdp));
        }
      }
      throw fault("route_denied");
    } catch (e) {
      if (e.code === "frame_busy" && !res.headersSent)
        return json(429, { error: "frame_busy" });
      if (!res.headersSent)
        json(400, {
          error: [
            "capture_failed_target",
            "capture_failed_activate",
            "capture_failed_grant",
            "capture_failed_tab",
            "capture_failed_stream",
            "capture_failed_resize",
            "capture_failed",
            "capture_target_missing",
            "needs_user",
            "private_mode",
            "receiver_privacy_unconfirmed",
            "handoff_invalid",
            "owner_session_invalid",
            "remember_unavailable",
            "unsupported_action",
            "unsupported_media",
          ].includes(e.code)
            ? e.code
            : "request_failed",
        });
      else res.destroy();
    }
  };
  const server = tls ? createTLSServer(tls, handler) : createServer(handler);
  let probing = false,
    nextProbe = 0;
  const expiry = setInterval(() => {
    if (ownerAuth?.expired()) {
      ownerAuth.revoke();
      session.suspend();
    }
    if (ownerAuth?.probe && !probing && Date.now() >= nextProbe) {
      nextProbe = Date.now() + 1000;
      probing = true;
      Promise.resolve(ownerAuth.probe())
        .catch(() => {
          ownerAuth.revoke();
          session.suspend();
        })
        .finally(() => {
          probing = false;
        });
    }
  }, 200);
  expiry.unref();
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  try {
    await new Promise((resolve, reject) => {
      const failed = (error) => reject(error);
      server.once("error", failed);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", failed);
        resolve();
      });
    });
  } catch {
    clearInterval(expiry);
    ownerAuth?.revoke();
    session.suspend();
    throw fault("broker_start_failed");
  }
  origin =
    (tls ? "https://127.0.0.1:" : "http://127.0.0.1:") + server.address().port;
  let closing;
  return {
    origin,
    close: () =>
      (closing ||= (async () => {
        session.suspend();
        clearInterval(expiry);
        ownerAuth?.revoke();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await session.close();
      })()),
  };
}
