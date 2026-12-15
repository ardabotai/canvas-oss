# Canvas Cast distribution

Use Canvas as the product name and Canvas Cast for the connector. The nova-cast package, protocol identifiers and private credential paths remain compatible.

## Installable package

`plugins/nova-cast` contains Codex and Claude plugin manifests, the generated skill and a hosted Streamable HTTP MCP configuration. Regenerate the skill with `node Web/script/build-skill.mjs` (checkout `Web/skills/nova-canvas/SKILL.md` and `LocalConnector/SKILL.md`) and `node Distribution/script/build.mjs` (plugin copy) after changing canonical instructions in `Web/control/instructions.mjs`. Live `/agent` serves the short introduction and `/SKILL.md` serves the full guide from that generator. Native CLI archives are packaged with `Distribution/script/package-native-cli.py`.

Use hosted MCP at `https://canvas.ardabot.ai/mcp` and start with `https://canvas.ardabot.ai/agent`.

For Claude Code, a direct MCP setup is:

```sh
claude mcp add --transport http nova-cast https://canvas.ardabot.ai/mcp
```

The public endpoint exposes tool discovery; control requires a user-supplied pairing link and a scoped control grant. MCP session IDs are not authorization. The skill explains claim recovery, private credentials, preview/publish and per-screen isolation.

This package does not install the LAN companion. Hosted agents cannot discover a home network. `../LocalConnector` is separately installed on the user's computer as one Rust `nova-cast` 0.4.0 binary plus Chrome (auto-detected or `NOVA_HOST_CHROME`). There is no Node, npm, `setup.sh`, or `cli.mjs` install path. Native `nova-cast` uses automatic launch admission and claims the receiver's pairing code privately, without a connector login or manual pairing step. Canvas TV receiver C7FCF205 is published; device serial registration is not required. Do not advertise universal TV or agent support.

## Submission copy

**Name:** Canvas Cast

**Attribution:** By ArdaBot

**Short description:** Give your AI agent the power to cast to your home TV and control an interactive canvas.

**Description:** Give your AI agent the power to cast to your home TV and control an interactive canvas. Build apps, display useful information, and interact with a screen made just for you. Supports compatible Google Cast displays through a local companion, plus paired browser canvases. By ArdaBot.

**Lead example prompt:** Build a live dashboard to watch the SpaceX launch on my TV.

**Additional examples:** Put a recipe on the kitchen screen and a scoreboard on the living room screen. Update the timer on my paired screen.

**Media guidance:** Verify the launch, schedule and available feed. Use supported Canvas playback; do not describe snapshots, replays or unavailable feeds as live video.

**Reviewer walkthrough:** Open Canvas in a separate browser. Supply its copied connection instructions to the agent. Claim with a privately saved recovery key; read display metrics; mark working; prepare an HTML or React draft; inspect its private preview; publish and verify the browser paint receipt. Execute an in-canvas interaction, inspect console errors, and verify disconnect revokes access. Repeat with a second browser screen to check independent routing. That headed path is complete without a Mac host or sink. Local Cast Streaming (`host_start` / `sink_start`) is an equally valid LAN launch for a home Mac and is a separate qualification; it must not be required to review the hosted canvas path.

**Boundaries:** Generated components are sandboxed. External AI providers run inference; Canvas does not include a chat model. Pairing secrets and durable grants must not be included in screenshots, listings, templates or ordinary memory. No claim of Netflix/DRM playback, arbitrary LAN reachability, synchronized mirroring or app-directory approval.

## Official submission references

- MCP Registry: https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx
- OpenAI: https://developers.openai.com/plugins/deploy/submission
- Claude: https://claude.com/blog/build-plugins-for-claude
- Meta Muse: https://muse.ai/platform
- Grok Bot templates: https://docs.x.ai/grok-bot/bots

## Public policies

- Privacy: https://canvas.ardabot.ai/privacy
- Terms: https://canvas.ardabot.ai/terms
- Support: support@ardabot.ai
