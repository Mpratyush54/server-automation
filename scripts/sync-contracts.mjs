#!/usr/bin/env node
/**
 * Copies the API response contracts (platform/api/src/contracts/*.ts) into the packages that
 * read API responses, so each Docker build (which only sees its own folder) has them:
 *
 *   platform/portal/src/app/contracts/
 *
 * The SDKs only post to ingest endpoints and read /sdk/config, which has no contract yet, so
 * they get no copy. Add a target below when one starts reading a typed response.
 *
 * The copies are committed. CI runs this script and fails on `git diff --exit-code` when a
 * contract changed without the copies. `--check` does the same comparison without writing.
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'platform/api/src/contracts');
const targets = [join(root, 'platform/portal/src/app/contracts')];

export const HEADER = [
  '// GENERATED FILE - do not edit.',
  '// Source: platform/api/src/contracts (edit there, then run `node scripts/sync-contracts.mjs`).',
  '',
].join('\n');

/** A contract file must stay type-only: no runtime imports from outside the folder. */
export function checkTypeOnly(name, text) {
  const problems = [];
  for (const m of text.matchAll(/^\s*(import|export)\b[^;]*?from\s+['"]([^'"]+)['"]/gm)) {
    const [line, kind, spec] = m;
    if (!spec.startsWith('./')) problems.push(`${name}: imports from outside the contracts folder (${spec})`);
    if (kind === 'import' && !/^\s*import\s+type\b/.test(line)) problems.push(`${name}: use \`import type\` (${spec})`);
  }
  if (/^\s*(export\s+)?(const|let|var|function|class|enum)\b/m.test(text)) problems.push(`${name}: contains runtime code (only types and interfaces are allowed)`);
  return problems;
}

/** The files the targets should hold: name -> text. */
export function expectedFiles(dir = source) {
  const files = new Map();
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
    const text = readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n');
    files.set(name, HEADER + text);
  }
  return files;
}

function main() {
  const check = process.argv.includes('--check');
  const files = expectedFiles();
  const problems = [...files.entries()].flatMap(([name, text]) => checkTypeOnly(name, text));
  let drift = 0;
  for (const target of targets) {
    if (!check) mkdirSync(target, { recursive: true });
    const present = existsSync(target) ? readdirSync(target).filter((f) => f.endsWith('.ts')) : [];
    for (const name of present) {
      if (files.has(name)) continue;
      drift++;
      if (check) problems.push(`${relative(root, join(target, name))}: no longer in the contracts folder`);
      else rmSync(join(target, name));
    }
    for (const [name, text] of files) {
      const path = join(target, name);
      const current = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/g, '\n') : null;
      if (current === text) continue;
      drift++;
      if (check) problems.push(`${relative(root, path)}: out of date`);
      else writeFileSync(path, text);
    }
  }
  if (problems.length) {
    for (const p of problems) console.error(`sync-contracts: ${p}`);
    if (check) console.error('Run `node scripts/sync-contracts.mjs` and commit the result.');
    process.exit(1);
  }
  console.log(check ? 'sync-contracts: copies are up to date' : `sync-contracts: ${drift} file(s) updated`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
