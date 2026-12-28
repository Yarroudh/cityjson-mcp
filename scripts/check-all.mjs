import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', '.git', 'input', '.cityjson-mcp-workspace'].includes(entry.name) ? [] : walk(p);
    return entry.isFile() && /\.m?js$/.test(p) ? [p] : [];
  });
}

const files = walk(root);
for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}
console.log(`Syntax-checked ${files.length} JavaScript files.`);
