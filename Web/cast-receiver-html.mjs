import { gunzipSync, brotliDecompressSync, inflateSync } from "node:zlib";

export const CAST_RECEIVER_BOOT = "6";
export const CAST_RECEIVER_PAGE = `/cast?boot=${CAST_RECEIVER_BOOT}`;
export const CAST_RECEIVER_CACHE_CONTROL =
  "no-store, no-cache, must-revalidate, max-age=0";

const HEAD_RE =
  /<script\b[^>]*\bid=["']nova-cast-receiver-head["'][^>]*>[\s\S]*?<\/script>/i;
const START_RE =
  /<script\b[^>]*\bid=["']nova-cast-receiver-start["'][^>]*>[\s\S]*?<\/script>/i;
const NEXT_CHUNK_RE = /<script\b[^>]*\bsrc=["']\/_next\//i;

export function isCastReceiverPath(pathname) {
  return pathname === "/cast" || pathname === "/cast/";
}

export function isCastReceiverRequest(req) {
  const method = req.method || "GET";
  if (method !== "GET" && method !== "HEAD") return false;
  if (req.headers?.rsc || req.headers?.["next-router-prefetch"]) return false;
  try {
    return isCastReceiverPath(
      new URL(req.url || "/", "http://nova.local").pathname,
    );
  } catch {
    return false;
  }
}

export function castReceiverBootOrder(html) {
  return {
    head: html.search(HEAD_RE),
    start: html.search(START_RE),
    nextChunk: html.search(NEXT_CHUNK_RE),
  };
}

function markEarly(script) {
  if (script.includes("data-nova-cast-early=")) return script;
  return script.replace(
    "<script",
    `<script data-nova-cast-early="${CAST_RECEIVER_BOOT}"`,
  );
}

/** Move the sync /cast boot scripts to the start of <head>, before Next chunks. */
export function injectCastReceiverBoot(html) {
  if (typeof html !== "string" || !html.includes("<head")) return html;
  const head = html.match(HEAD_RE);
  const start = html.match(START_RE);
  if (!head || !start) return html;
  const without = html.replace(HEAD_RE, "").replace(START_RE, "");
  const boot = `${markEarly(head[0])}${markEarly(start[0])}`;
  return without.replace(/<head([^>]*)>/i, `<head$1>${boot}`);
}

/** Next compresses when the client sends Accept-Encoding (Chrome, Playwright, Ultra). */
export function decodeCastReceiverBody(buf, contentEncoding) {
  if (!buf || !buf.length) return buf;
  const enc = String(contentEncoding || "").toLowerCase();
  try {
    if (enc.includes("br")) return brotliDecompressSync(buf);
    if (
      enc.includes("gzip") ||
      (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)
    )
      return gunzipSync(buf);
    if (enc.includes("deflate")) return inflateSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function headerMapSet(map, name, value) {
  map.set(String(name).toLowerCase(), [name, value]);
}

function applyHeaders(origSetHeader, map) {
  for (const [name, value] of map.values()) origSetHeader(name, value);
}

function chunkToBuffer(chunk, encoding) {
  if (chunk == null) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string")
    return Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
  return Buffer.from(chunk);
}

/** Buffer a /cast HTML response, hoist CAF boot, and disable caching. */
export function attachCastReceiverHtmlFilter(res) {
  const chunks = [];
  const pending = new Map();
  const orig = {
    write: res.write.bind(res),
    end: res.end.bind(res),
    writeHead: res.writeHead.bind(res),
    setHeader: res.setHeader.bind(res),
    removeHeader: res.removeHeader.bind(res),
    appendHeader: res.appendHeader?.bind(res),
    flushHeaders: res.flushHeaders?.bind(res),
  };

  res.setHeader = (name, value) => {
    headerMapSet(pending, name, value);
    return res;
  };
  res.getHeader = (name) => pending.get(String(name).toLowerCase())?.[1];
  res.hasHeader = (name) => pending.has(String(name).toLowerCase());
  res.removeHeader = (name) => {
    pending.delete(String(name).toLowerCase());
    return res;
  };
  if (orig.appendHeader) {
    res.appendHeader = (name, value) => {
      const key = String(name).toLowerCase();
      const prev = pending.get(key);
      headerMapSet(pending, name, prev ? [].concat(prev[1], value) : value);
      return res;
    };
  }
  res.writeHead = (statusCode, reason, headers) => {
    if (statusCode) res.statusCode = statusCode;
    const hd = typeof reason === "object" && reason ? reason : headers;
    if (hd) {
      for (const [name, value] of Object.entries(hd))
        headerMapSet(pending, name, value);
    }
    return res;
  };
  if (orig.flushHeaders) res.flushHeaders = () => {};

  res.write = (chunk, encoding, cb) => {
    const buf = chunkToBuffer(chunk, encoding);
    if (buf) chunks.push(buf);
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") done();
    return true;
  };

  res.end = (chunk, encoding, cb) => {
    const done =
      typeof chunk === "function"
        ? chunk
        : typeof encoding === "function"
          ? encoding
          : cb;
    if (chunk && typeof chunk !== "function") {
      const buf = chunkToBuffer(chunk, encoding);
      if (buf) chunks.push(buf);
    }
    const body = decodeCastReceiverBody(
      Buffer.concat(chunks),
      pending.get("content-encoding")?.[1],
    );
    const type = String(pending.get("content-type")?.[1] || "");
    let payload = body;
    if (
      type.includes("text/html") ||
      (!type && body.includes(Buffer.from("<head")))
    ) {
      const html = injectCastReceiverBoot(body.toString("utf8"));
      payload = Buffer.from(html, "utf8");
    }
    headerMapSet(pending, "Cache-Control", CAST_RECEIVER_CACHE_CONTROL);
    headerMapSet(pending, "Pragma", "no-cache");
    headerMapSet(pending, "Expires", "0");
    pending.delete("content-encoding");
    headerMapSet(pending, "Content-Length", String(payload.length));
    applyHeaders(orig.setHeader, pending);
    orig.writeHead(res.statusCode || 200);
    const result = orig.end(payload);
    if (typeof done === "function") done();
    return result;
  };
}
