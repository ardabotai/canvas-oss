// Public, non-destructive edge checks. No pairing code or credentials needed.
// node Web/script/check-agent-access.mjs https://canvas.ardabot.ai
const origin = new URL(process.argv[2] || "https://canvas.ardabot.ai").origin;
const agents = [
  "curl/8.7.1",
  "Python-urllib/3.9",
  "python-requests/2.32.3",
  "node",
  "Claude-User/1.0",
  "ChatGPT-User/1.0",
  "",
];
const jsonError = (code) => (text) => {
  const value = JSON.parse(text);
  return value.ok === false && value.error?.code === code;
};
const checks = [
  { path: "/", status: 200, match: (text) => /canvas/i.test(text) },
  ...["/agent", "/agent/quickstart", "/SKILL.md"].map((path) => ({
    path,
    status: 200,
    match: (text) =>
      text.includes("claim_canvas") && text.includes("execute_script"),
  })),
  {
    path: "/agent.json",
    status: 200,
    match: (text) => !!JSON.parse(text).endpoints?.claim_canvas,
  },
  {
    path: "/control/pairing_status",
    body: { code: "invalid" },
    status: 400,
    match: jsonError("code_malformed"),
  },
  {
    path: "/control/get_canvas",
    body: {},
    status: 401,
    match: jsonError("unauthorized"),
  },
  {
    // Code-bearing API traffic should reach Canvas's authorization layer too.
    path: "/control/create_component",
    body: {
      operationID: "unauthenticated-edge-check",
      expectedRevision: 0,
      title: "Edge check",
      format: "html",
      source:
        '<h1>Hello</h1><script>document.querySelector("h1").textContent="Canvas";</script>',
    },
    status: 401,
    match: jsonError("unauthorized"),
  },
  {
    path: "/mcp",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "nova-edge-check", version: "1.0" },
      },
    },
    status: 200,
    match: (text) => !!JSON.parse(text).result?.serverInfo,
  },
];
let failures = 0;
for (const userAgent of agents) {
  for (const check of checks) {
    try {
      const response = await fetch(origin + check.path, {
        method: check.body ? "POST" : "GET",
        headers: {
          "User-Agent": userAgent,
          Accept: "application/json, text/event-stream, text/plain, text/html",
          ...(check.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(check.body ? { body: JSON.stringify(check.body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      const passed =
        response.status === check.status &&
        !response.headers.has("cf-mitigated") &&
        check.match(text);
      if (!passed) failures++;
      console.log(
        `${passed ? "PASS" : "FAIL"} ${userAgent || "empty User-Agent"} ${check.path}: HTTP ${response.status}`,
      );
    } catch {
      failures++;
      console.log(
        `FAIL ${userAgent || "empty User-Agent"} ${check.path}: request or response validation failed`,
      );
    }
  }
}
console.log(
  `${agents.length * checks.length - failures}/${agents.length * checks.length} edge checks passed.`,
);
process.exitCode = failures ? 1 : 0;
