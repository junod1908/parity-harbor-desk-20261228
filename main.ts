// Sandbox entrypoint: hand the bind receipt to the grader.
// The live bot runs outside the sandbox (node/bot.mjs); this program
// only copies PREDICTED.json from the repository to /output.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(sourceDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to output');
