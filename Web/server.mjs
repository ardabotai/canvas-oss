import { renderRelay } from "./control/render-relay.mjs";
import { createServer } from "node:http";
import next from "next";
import { mountControl } from "./control/service.mjs";
import {
  attachCastReceiverHtmlFilter,
  isCastReceiverRequest,
} from "./cast-receiver-html.mjs";
const dev = process.argv.includes("--dev");
const port = Number(process.env.PORT || 3000);
const hostname = process.env.HOST || "127.0.0.1";
const origin = new URL(
  process.env.NOVA_PUBLIC_ORIGIN || `http://127.0.0.1:${port}`,
).origin;
if (
  !origin.startsWith("https://") &&
  !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
)
  throw Error("NOVA_PUBLIC_ORIGIN must be HTTPS except on localhost.");
const app = next({
  dev,
  dir: import.meta.dirname,
  hostname,
  port,
  ...(dev && process.env.NOVA_DEV_WEBPACK === "1" ? { webpack: true } : {}),
});
await app.prepare();
const handle = app.getRequestHandler();
const upgrade = app.getUpgradeHandler();
const server = createServer(async (req, res) => {
  try {
    if (isCastReceiverRequest(req)) attachCastReceiverHtmlFilter(res);
    if (!(await control.handle(req, res))) await handle(req, res);
  } catch {
    if (!res.headersSent) res.writeHead(500);
    res.end("Request failed.");
  }
});
const control = mountControl(server, { origin });
const renderUpgrade = renderRelay(origin);
server.on("upgrade", (req, socket, head) => {
  if (req.url === "/render-socket") return renderUpgrade(req, socket, head);
  // Canvas WebSockets terminate directly in Elixir, never in Node.
  if (req.url === "/control/socket") socket.destroy();
  else void upgrade(req, socket, head);
});
server.requestTimeout = 35000;
server.headersTimeout = 10000;
server.listen(port, hostname, () =>
  process.stdout.write(`Canvas listening at ${origin}\n`),
);
function stop() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
