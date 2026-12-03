// Fails when a string passed to vscode.l10n.t() has no translation in a bundle, or a
// translation is no longer used. Keeps every language complete as the UI changes.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = 'src/vscode';
const used = new Set();
for (const name of readdirSync(sourceDir)) {
  const text = readFileSync(join(sourceDir, name), 'utf8');
  for (const match of text.matchAll(/l10n\.t\(\s*'((?:[^'\\]|\\.)*)'/g)) {
    used.add(match[1].replace(/\\'/g, "'"));
  }
}

let failed = false;
for (const name of readdirSync('l10n').filter((n) => n.startsWith('bundle.l10n.'))) {
  const bundle = JSON.parse(readFileSync(join('l10n', name), 'utf8'));
  for (const message of used) {
    if (!(message in bundle)) {
      console.error(`${name}: missing translation for "${message}"`);
      failed = true;
    }
  }
  for (const message of Object.keys(bundle)) {
    if (!used.has(message)) {
      console.error(`${name}: unused translation "${message}"`);
      failed = true;
    }
  }
}

const nls = JSON.parse(readFileSync('package.nls.json', 'utf8'));
for (const name of readdirSync('.').filter((n) => /^package\.nls\..+\.json$/.test(n))) {
  const localized = JSON.parse(readFileSync(name, 'utf8'));
  for (const key of Object.keys(nls)) {
    if (!(key in localized)) {
      console.error(`${name}: missing key "${key}"`);
      failed = true;
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log(`l10n OK: ${used.size} messages`);
