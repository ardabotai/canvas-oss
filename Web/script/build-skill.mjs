import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { instructions } from "../control/instructions.mjs";
await writeFile(
  new URL("../skills/nova-canvas/SKILL.md", import.meta.url),
  instructions(),
);

await mkdir(new URL("../../LocalConnector/", import.meta.url), { recursive: true });
await writeFile(new URL("../../LocalConnector/SKILL.md", import.meta.url), instructions("https://canvas.ardabot.ai").replace("name: nova-canvas", "name: nova-local").replace(/^description:.*$/m, "description: Give your AI agent the power to cast to your home TV and control an interactive canvas. Pair a headed Canvas tab, phone or QR, or discover a Cast screen and render on that discovery id. Legacy CAF uses connect_screen."));

// Distribution plugin copy (asserted equal in tests/instructions.test.ts).
// Container builds copy only Canvas/ and Web/, so skip when the plugin tree
// is absent instead of failing the Web build.
const distribution = new URL(
  "../../Distribution/plugins/nova-cast/skills/nova-cast/",
  import.meta.url,
);
if (existsSync(distribution))
  await writeFile(
    new URL("SKILL.md", distribution),
    instructions("https://canvas.ardabot.ai")
      .replace("name: nova-canvas", "name: nova-cast")
      .replace("# Control this screen", "# Canvas: control this screen"),
  );
