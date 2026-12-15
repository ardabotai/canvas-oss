import { test, expect } from "@playwright/test";
import { createServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
test("direct HTTPS fetch, SSE, WSS and external assets stay inside the browser sandbox", async ({
  browser,
  request,
}) => {
  const directory = mkdtempSync(join(tmpdir(), "nova-tls-"));
  const key = join(directory, "key.pem"),
    cert = join(directory, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  const observed = new Set<string>();
  const server = createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (req, res) => {
      observed.add(req.url!);
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.url === "/data") {
        expect(req.headers.origin).toBe("null");
        res.setHeader("Content-Type", "application/json");
        res.end('{"value":"fetch works"}');
      } else if (req.url === "/events") {
        res.setHeader("Content-Type", "text/event-stream");
        res.end("data: SSE works\n\n");
      } else if (req.url === "/asset.js") {
        res.setHeader("Content-Type", "application/javascript");
        res.end(
          'document.querySelector("#asset").textContent="HTTPS asset works"',
        );
      } else if (req.url === "/style.css") {
        res.setHeader("Content-Type", "text/css");
        res.end("h1{color:rgb(0,255,255)}");
      } else {
        res.writeHead(404);
        res.end();
      }
    },
  );
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    observed.add("/ws");
    ws.send("WSS works");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  try {
    await page.goto(process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100");
    await expect(page.locator(".qr")).toBeVisible();
    const code = new URL(
      (await page.locator(".pair-link").getAttribute("href"))!,
    ).hash.slice(1);
    const token = (
      await (
        await request.post("/control/claim_canvas", { data: { code } })
      ).json()
    ).result.controlToken;
    const response = await request.post("/control/create_component", {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        operationID: crypto.randomUUID(),
        expectedRevision: 0,
        title: "Live feeds",
        format: "html",
        source: `<link rel="stylesheet" href="https://127.0.0.1:${port}/style.css"><h1>Feeds</h1><p id="asset"></p><p id="fetch"></p><p id="sse"></p><p id="ws"></p><script src="https://127.0.0.1:${port}/asset.js"></script><script>fetch('https://127.0.0.1:${port}/data').then(r=>r.json()).then(d=>document.querySelector('#fetch').textContent=d.value);const sse=new EventSource('https://127.0.0.1:${port}/events');sse.onmessage=e=>{document.querySelector('#sse').textContent=e.data;sse.close()};const ws=new WebSocket('wss://127.0.0.1:${port}/ws');ws.onmessage=e=>{document.querySelector('#ws').textContent=e.data;ws.close()};</script>`,
      },
    });
    expect(await response.json()).toMatchObject({
      ok: true,
      result: { receipt: "paint" },
    });
    const frame = page.frameLocator("iframe");
    for (const text of [
      "fetch works",
      "SSE works",
      "WSS works",
      "HTTPS asset works",
    ])
      await expect(frame.getByText(text, { exact: true })).toBeVisible();
    await expect(frame.locator("h1")).toHaveCSS("color", "rgb(0, 255, 255)");
    expect(observed).toEqual(
      new Set(["/data", "/events", "/asset.js", "/style.css", "/ws"]),
    );
  } finally {
    await context.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
