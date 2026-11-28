import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// Syntax-check every module in the project. Parsing only — it does not run the bot.
const files = ['index.js'];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith('.js')) files.push(path);
  }
}

walk('src');

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    const detail = err.stderr?.toString().trim() || err.message;
    process.stderr.write(`\n✗ ${file}\n${detail}\n`);
  }
}

if (failed > 0) {
  console.log(`\n${failed} of ${files.length} files failed the syntax check`);
  process.exit(1);
}
console.log(`✓ ${files.length} files passed the syntax check`);
