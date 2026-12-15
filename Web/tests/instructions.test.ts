import { expect, it } from "vitest";
import { commands, schemaFor } from "../control/commands.mjs";
import { toolMetadata } from "../control/tool-metadata.mjs";
import { browserQuickstart, instructions, instructionsJson, hostedMcpInstructions } from "../control/instructions.mjs";
import { readFile } from "node:fs/promises";

it("keeps the QR guide short, actionable and consistent across agent surfaces", () => {
  const origin = "https://canvas.example";
  const guide = browserQuickstart(origin);
  const spec = instructionsJson(origin);
  expect(guide.split(/\s+/).length).toBeLessThan(500);
  expect(guide).not.toContain("YOUR_NOVA_ORIGIN");
  expect(guide).not.toContain("## Commands");
  expect(guide).toContain(spec.instructions);
  expect(guide).toContain(`${origin}/agent.json`);
  expect(guide).toContain(`${origin}/display/agent`);
  expect(instructions(origin)).toContain(guide);
  expect(hostedMcpInstructions).toContain(spec.firstSession);
  expect(guide.slice(0, 1100)).toContain(spec.firstSession);
  for (const cue of ["programmable screen", "their request", "Preserve existing work",
    "Welcome to Canvas", "just connect", "wait for their choice", "Never switch screens"])
    expect(spec.firstSession).toContain(cue);
  for (const tool of ["pairing_status", "claim_canvas", "get_canvas", "prepare_draft",
    "screenshot_draft", "publish_draft", "set_component_data", "disconnect_canvas"]) {
    expect(guide).toContain(tool);
    expect(spec.endpoints[tool]).toBeDefined();
  }
  expect(guide.indexOf("claimKey")).toBeLessThan(guide.indexOf("claim_canvas"));
  expect(guide).toContain("unknown outcome");
  expect(guide).toContain("result.receipt");
});

it("generates instructions from every tool definition", () => {
  const doc = instructions("https://canvas.example");
  for (const name of Object.keys(commands)) {
    expect(doc).toContain(`/control/${name}`);
    expect(schemaFor(name)).toHaveProperty("type", "object");
  }
  expect(doc).toContain("nova.setState");
  expect(doc).toContain("LIVE DATA");
  expect(doc).toContain("merge:true");
  expect(doc).toContain("Sparkline");
  expect(doc).toContain("useLiveData");
  expect(doc).toContain(".agents/skills/nova-canvas/SKILL.md");
  expect(doc).toContain(".claude/skills/nova-canvas/SKILL.md");
  expect(doc).toContain("https://canvas.example/SKILL.md");
});

it("documents headed pairing and Streaming as equal paths", async () => {
  const doc = instructions("https://canvas.example");
  expect(doc).toContain("## Headed pairing (separate from local Streaming)");
  expect(doc).toContain("## Launch Streaming and paint");
  expect(doc).toContain("**Legacy CAF:**");
  expect(doc).toContain("https://nova.ardabot.ai/appliance");
  expect(doc).toContain("binding.screenID");
  expect(doc).toContain("claim_canvas");
  expect(doc).toContain("Do not install or discover for this path");
  expect(doc).toContain("**Seat A — private draft preview.**");
  expect(doc).toContain("**Seat B — Streaming TV host (native Chrome).**");
  expect(doc).toContain("Playwright 1.63.0");
  expect(doc).not.toContain("follow the local discovery section below first");
  const spec = instructionsJson("https://canvas.example");
  expect(spec.connectionPaths.headed).toContain("claim_canvas");
  expect(spec.connectionPaths.streaming).toContain(
    "discover → user selection and playback approval → render with the discovery UUID as screenID",
  );
  expect(spec.connectionPaths.streaming).toContain(
    "get_canvas, read_*, inspect, and disconnect_canvas do not start playback",
  );
  expect(spec.connectionPaths.streaming).toContain(
    "A later render after host_stop or worker failure starts the host again",
  );
  expect(spec.connectionPaths.legacyCaf).toContain("connect_screen");
  expect(hostedMcpInstructions).toContain("headed-browser path");
  expect(hostedMcpInstructions).toContain("render with the discovery UUID as screenID");
  expect(hostedMcpInstructions).toContain(
    "Probe, host_start, tab capture and sink start/recover run inside that render",
  );
  expect(hostedMcpInstructions).toContain("Never put previewURL");
  const local = await readFile(
    new URL("../../LocalConnector/SKILL.md", import.meta.url),
    "utf8",
  );
  expect(local).toBe(
    instructions("https://canvas.ardabot.ai")
      .replace("name: nova-canvas", "name: nova-local")
      .replace(
        /^description:.*$/m,
        "description: Give your AI agent the power to cast to your home TV and control an interactive canvas. Pair a headed Canvas tab, phone or QR, or discover a Cast screen and render on that discovery id. Legacy CAF uses connect_screen.",
      ),
  );
  const dist = await readFile(
    new URL("../../Distribution/plugins/nova-cast/skills/nova-cast/SKILL.md", import.meta.url),
    "utf8",
  );
  expect(dist).toBe(
    instructions("https://canvas.ardabot.ai")
      .replace("name: nova-canvas", "name: nova-cast")
      .replace("# Control this screen", "# Canvas: control this screen"),
  );
});

it("documents the native installer and keeps generated agent skills aligned", async () => {
  const doc = instructions("https://canvas.example");
  expect(doc).not.toContain('node "$NOVA_CLI"');
  expect(doc).toContain("nova-cast mcp");
  expect(doc).toContain("curl -fsSL https://downloads.ardabot.ai/install.sh | sh");
  expect(doc).toContain("irm https://downloads.ardabot.ai/install.ps1 | iex");
  expect(doc).toContain("nova-cast --version");
  expect(doc).toContain("Nested slots");
  expect(doc).toMatch(/set_component_data.*slot|slot.*set_component_data/);
  expect(doc).toContain("nova-cast prepare_draft < request.json");
  expect(doc).toContain("## Muse sign-in / pairing — FUTURE PLACEHOLDER");
  const saved = await readFile(
    new URL("../skills/nova-canvas/SKILL.md", import.meta.url),
    "utf8",
  );
  expect(saved).toBe(instructions());
  expect(saved).not.toContain('node "$NOVA_CLI"');
  expect(saved).toContain("binding.screenID");
  for (const tool of Object.values(toolMetadata)) {
    expect(tool.description).not.toMatch(
      /Node\.js|setup\.sh|native\.binaries|downloads\.ardabot/,
    );
  }
});

it("documents confirmed saved-grant recovery and local-only forgetting", () => {
  const doc = instructions();
  expect(doc).toContain("Saved legacy CAF credential revoked / invalid");
  expect(doc).toContain("forget_screen");
  expect(doc).toContain("within 60 seconds");
  expect(doc).toContain("private 0600 atomic write");
  expect(doc).toContain("Transport errors, malformed success and unknown launches do not authorize re-pairing");
});


it("keeps recipe payloads aligned with actual control schemas", async () => {
  const recipe = await readFile(new URL("../../docs/component-recipes.md", import.meta.url), "utf8");
  const payloads = [...recipe.matchAll(/```json\n([\s\S]*?)\n```/g)];
  expect(payloads).toHaveLength(1);
  for (const [, payload] of payloads) {
    expect(commands.set_component_data.schema.safeParse(JSON.parse(payload)).success).toBe(true);
  }
});

it("documents the same minimal private-control request on both agent surfaces", async () => {
  const cloud = await readFile(new URL("../../DisplayRelay/SKILL.md", import.meta.url), "utf8");
  for (const doc of [instructions(), cloud]) {
    const section = doc.split("## Private control link (paired cloud display pilot)")[1]?.split("\n## ")[0];
    expect(section).toBeTruthy();
    const json = section!.match(/```json\n([\s\S]*?)\n```/)?.[1];
    expect(JSON.parse(json!)).toEqual({ name: "request_control", args: {} });
    expect(section).toContain("canvas display-control --screen NAME < /private/request.json");
    expect(section).toContain("without opening, previewing,");
    expect(section).toContain("Do not enter real account credentials");
  }
});

it("uses Canvas in agent guidance, example screens and plugin titles", async () => {
  const origin = "https://canvas.ardabot.ai";
  const docs = await Promise.all([
    "../skills/nova-canvas/SKILL.md",
    "../../LocalConnector/SKILL.md",
    "../../DisplayRelay/SKILL.md",
    "../../Distribution/plugins/nova-cast/skills/nova-cast/SKILL.md",
    "../../LocalConnector/cli/receiver-agent.md",
    "../../LocalConnector/cli/schema/mcp.json",
    "../evals/component-prompts.json",
    "../../Distribution/plugins/nova-cast/.codex-plugin/plugin.json",
    "../../Distribution/plugins/nova-cast/.claude-plugin/plugin.json",
    "../../Distribution/registry/server.json",
  ].map((path) => readFile(new URL(path, import.meta.url), "utf8")));
  for (const text of [
    ...docs, instructions(origin), hostedMcpInstructions,
    JSON.stringify(instructionsJson(origin)), JSON.stringify(toolMetadata),
  ]) {
    // Preserve case-sensitive runtime identifiers like nova-cast and window.nova.
    expect(text).not.toMatch(/\bNova\b|https:\/\/nova\.ardabot\.ai\/mcp/);
    expect(text).toContain("Canvas");
  }
  for (const name of ["prepare_draft", "update_draft", "queue_component"] as const)
    expect(commands[name].example.source).toContain("Welcome to Canvas");
});
