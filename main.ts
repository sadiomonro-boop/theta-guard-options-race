// Theta Guard sandbox entrypoint.
//
// The scored sandbox is deliberately boring: it performs no network calls,
// reads no secrets, and simply carries the bind receipt (PREDICTED.json)
// from the repository mount to the output mount, byte for byte. All live
// trading happens outside the sandbox in node/bot.mjs.

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Directory overrides exist for local testing; the sandbox defaults
// are the repository mount (/bot) and the output mount (/output).
const sourceDir = process.env.MAKEFUN_BOT_DIR?.trim() || '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
const receiptName = 'PREDICTED.json';

function main(): void {
  const sourcePath = join(sourceDir, receiptName);
  const outputPath = join(outputDir, receiptName);

  if (!existsSync(sourcePath)) {
    console.error(`missing bind receipt at ${sourcePath}`);
    process.exit(1);
  }

  const sourceBytes = statSync(sourcePath).size;
  if (sourceBytes === 0) {
    console.error(`bind receipt at ${sourcePath} is empty`);
    process.exit(1);
  }

  mkdirSync(outputDir, { recursive: true });
  copyFileSync(sourcePath, outputPath);

  const bytes = statSync(outputPath).size;
  if (bytes !== sourceBytes) {
    console.error(`copy size mismatch: source ${sourceBytes} bytes, output ${bytes} bytes`);
    process.exit(1);
  }
  console.log(`copied ${receiptName} (${bytes} bytes) to ${outputPath}`);
}

main();
