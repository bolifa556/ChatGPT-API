// Removes the fixtures this repository's tests leave under data/testing.
// Only direct child directories with a name a test creates are removed;
// everything else in the installation is left untouched.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const area = path.join(root, 'data', 'testing');
const fixed = new Set(['launcher', 'migration', 'router']);
const pattern = /^(?:account-isolation|adapter-optimization|catalog-refresh|console-sources|entry-scope|gateway-transport|image-generation|image-reference|mini-context|native-catalog|native-performance-check|native-provider-binding|native-switch|native-wait|recovery 中文|responses-images|session-(?:adapter-crash|launcher-crash|native-crash|normal|power-loss|stalled-close)|transport|ws|ws-interrupt)-[A-Za-z0-9]{3,32}$/;

let removed = 0;
const skipped = [];
try {
  if (fs.lstatSync(area).isSymbolicLink()) throw new Error('data/testing is a link');
  for (const entry of fs.readdirSync(area, { withFileTypes: true })) {
    if (!entry.isDirectory() || !(fixed.has(entry.name) || pattern.test(entry.name))) continue;
    try {
      fs.rmSync(path.join(area, entry.name), { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      removed++;
    } catch { skipped.push(entry.name); }
  }
} catch (error) {
  if (error.code !== 'ENOENT') { console.error('Fixture cleanup failed: ' + error.message); process.exitCode = 1; }
}
console.log(JSON.stringify({ removed, skipped }));
