import { mkdir, writeFile } from 'node:fs/promises';
import { instructions } from '../../Web/control/instructions.mjs';
const directory = new URL('../plugins/nova-cast/skills/nova-cast/', import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL('SKILL.md', directory), instructions('https://canvas.ardabot.ai')
  .replace('name: nova-canvas', 'name: nova-cast')
  .replace('# Control this screen', '# Canvas: control this screen'));
console.log('Generated Canvas Cast distribution skill from canonical command instructions.');
