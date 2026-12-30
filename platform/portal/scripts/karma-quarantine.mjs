// Reads karma-quarantine.txt: one spec path per line, # starts a comment.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const portalRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
export const quarantineFile = join(portalRoot, 'karma-quarantine.txt');

export function parseQuarantine(text) {
  return text.split(/\r?\n/)
    .map(line => line.replace(/#.*$/, '').trim())
    .filter(Boolean);
}

export function readQuarantine() {
  return parseQuarantine(readFileSync(quarantineFile, 'utf8'));
}
