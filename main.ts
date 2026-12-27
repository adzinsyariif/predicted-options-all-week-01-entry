// Sandbox entrypoint (Node 22, stdlib only, no network, no secrets).
// Copies PREDICTED.json from beside this file (the repository root) to
// /output/PREDICTED.json. Live trading runs outside the sandbox via node/bot.mjs.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const source = existsSync(join(scriptDir, 'PREDICTED.json'))
  ? join(scriptDir, 'PREDICTED.json')
  : join(process.env.MAKEFUN_BOT_DIR ?? '/bot', 'PREDICTED.json');
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(source, join(outputDir, 'PREDICTED.json'));
  console.log(`copied ${source} -> ${join(outputDir, 'PREDICTED.json')}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${source}: ${(err as Error).message}`);
  process.exit(1);
}
