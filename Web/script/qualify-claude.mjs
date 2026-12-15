// Optional real-agent acceptance test. Requires an already authenticated Claude Code CLI.
// Uses a disposable browser profile and local canvas. Never records its control grant.
import { chromium } from "@playwright/test";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = await mkdtemp(join(tmpdir(), "nova-claude-"));
const evidence = new URL("../../reports/local/nova-web-v1/", import.meta.url);
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
try {
  await page.goto(process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3000");
  await page.locator(".qr").waitFor();
  const image = join(directory, "screen.png");
  await page.screenshot({ path: image });
  const prompt = `This is a disposable local Canvas acceptance test. Read the image at ${image}. Follow the screen's instructions and use only its localhost origin to connect. Build a useful React counter titled "Claude qualification" with persistent state. Then use the canvas live-script API to set its counter to 5, edit the component in place to add the heading "Built with my agent", and read the canvas to verify browser acknowledgement. Do not read unrelated files or use other services. Keep credentials private; do not print tokens or save them in evidence. HTTP via Python or curl is allowed. Put any temporary files only in ${directory}. Report what actually worked. You have no preinstalled Canvas skill; discover instructions through the link visible in the screenshot. If the screenshot code is ambiguous, say so rather than guessing repeatedly.`;
  const child = spawn(
    "claude",
    [
      "-p",
      "--no-session-persistence",
      "--tools",
      "Read,Bash",
      "--allowedTools",
      "Read",
      "Bash",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "user",
    ],
    { cwd: directory, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin.end(prompt);
  let output = "",
    stderr = "";
  child.stdout.on("data", (b) => (output += b));
  child.stderr.on("data", (b) => (stderr += b));
  const timeout = setTimeout(() => child.kill("SIGTERM"), 180000);
  const code = await new Promise((resolve) => child.on("close", resolve));
  clearTimeout(timeout);
  output = output.replace(/[A-Za-z0-9_-]{43}/g, "[redacted capability]");
  await writeFile(new URL("claude-result.txt", evidence), output);
  await page.screenshot({
    path: new URL("claude-result.png", evidence).pathname,
  });
  const texts = (await page.locator("iframe").count())
    ? await page.frameLocator("iframe").locator("body").innerText()
    : await page.locator("main").innerText();
  const safeTexts = texts.replace(
    /[A-Za-z0-9_-]{43}/g,
    "[redacted capability]",
  );
  const passed =
    code === 0 && texts.includes("Built with my agent") && texts.includes("5");
  await writeFile(
    new URL("claude-qualification.json", evidence),
    JSON.stringify(
      {
        cli: "Claude Code",
        exitCode: code,
        passed,
        renderedText: safeTexts.slice(0, 3000),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      exitCode: code,
      passed,
      renderedText: safeTexts.slice(0, 1000),
      report: "reports/local/nova-web-v1/claude-result.txt",
    }),
  );
  if (!passed) process.exitCode = 1;
} finally {
  await browser.close();
  await rm(directory, { recursive: true, force: true });
}
